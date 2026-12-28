/**
 * @module lib/inventory/executive-theoretical-vs-physical
 * @description Motor ejecutivo integral "Platillos Vendidos & Consumo Teórico (POS) vs. Consumo Físico Real (Sobrantes + Bodega QBO)"
 *   para las 15 sucursales y todos los insumos alimenticios/operativos de Orden Diaria en Tacos Gavilan.
 *
 * @businessRules
 *   - **Cobertura Total de Platillos Vendidos en Toast POS (10 Familias)**:
 *     1. Tacos y Taco Plates (sumando exactamente los 3 sub-tacos reales de cada Taco Plate).
 *     2. Burritos (Regular, Super, Meat Only 2 × cuchara 6 fl oz y Burritos de Desayuno).
 *     3. Quesadillas (Regular, Super Quesadilla y Quesadilla de Queso).
 *     4. Mulitas (Regular y Super Mulita).
 *     5. Sopes (de carne y de frijol).
 *     6. Tortas (de carne, Cubana, Milanesa, Jamón y Huevo).
 *     7. Platos, Super Nachos, Desayunos y Sides de Carne.
 *     8. Party Trays / Fiesta Platters (15-20, 20-25, 25-30, 30-40 personas) y Carne por Libra (2/6/12 lb).
 *     9. Acompañamientos y Extras (Arroz, Frijol, Guacamole, Chips, Tortillas, Quesos extra).
 *     10. Aguas Frescas, Champurrado, Bebidas y Postres (Flan y Cheesecake individuales).
 *   - **Cobertura Total de Insumos de Cocina y Orden Diaria (~45 SKUs alimenticios/empaque directo)**:
 *     * Excluye uniformes (camisas, chamarras, gorras) y químicos/papelería de limpieza.
 *     * Normaliza `Papelito Para Torta` a costo por pieza individual (`purchase_unit_cost / 60 = $0.48/pza`),
 *       ya que en Orden Diaria y recetas se contabiliza por hoja/pieza y no por paquete de 60.
 *     * Para las 8 proteínas activas aplica `inventory_items.yield_percent` vivo con fallback en `CALIBRATED_PROTEIN_SPECS`
 *       (`Asada 50.5%`, `Pollo 66.25%`, `Pastor 60.0%`, `Cabeza 100.0%`, `Lengua 90.0%`, `Carnitas 70.0%`,
 *       `Buche 71.67%`, `Chorizo 55.0%`) y pesos calibrados por cuchara (`lib/inventory/scoop-weights.ts`).
 *     * Para insumos de salsabar/autoservicio sin botón unitario en caja (`isHistoricalMassBalanceItem`),
 *       compara contra la mediana histórica propia de cada sucursal por cada $1,000 USD de venta neta
 *       y los identifica con transparencia como `'salsabar_benchmark'`.
 *   - **Conciliación Telescópica Exacta Mismo-Tramo `(t0, t1]`**:
 *     * Ignora conteos automáticos `AUTO_CYCLE_V2` y capturas aisladas de sábado (`dow === 6`).
 *     * `Consumo Físico Real = Sobrante(t0) + Entregas_Bodega_QBO[t0, t1) ± Traspasos_Tiendas(t0, t1] - Sobrante(t1)`.
 *     * Compara ese consumo físico estrictamente contra el consumo teórico POS de los mismos días `(t0, t1]`
 *       para eliminar cualquier distorsión cuando a una tienda le falta un conteo intermedio.
 *
 * @dataFlow
 *   `pmix_daily_cache` + `sales_daily_cache` + `inventory_counts` + `inventory_orders`/`inventory_order_lines`
 *   + `inventory_store_transfers` + `recipes` + `inventory_items`
 *   -> `computeExecutiveTheoreticalVsPhysicalReport()` -> `GET /api/food-cost/teorico-vs-fisico`.
 *
 * @notes
 *   - [2026-11-25] Blindaje de 5 Capas para Supabase `ci_small` (2 GB RAM):
 *     1) Lectura streaming de `pmix_daily_cache` vía `readPmixDailyCacheChunked` (`<= 15` filas/petición HTTP = ~3.2 MB JSONB,
 *        cero `OFFSET` y cero acumulación del arreglo `pmixRows` en RAM).
 *     2) Reconciliación QBO unificada en 1 sola llamada (cero fan-out paralelo de 15× y omitida si `endDate < todayLA - 45d`).
 *     3) Filtrado SQL de dos niveles en `inventory_counts` e `inventory_order_lines`: ventana corta `[startDate - 4d, endDate]`
 *        acotada a `eligibleItemIds` (~45 SKUs) sin `AUTO_CYCLE_V2`, y lookback histórico `[startDate - 28d, startDate - 5d]`
 *        restringido exclusivamente a `massBalanceItemIds` (~9 SKUs salsabar), reduciendo ~70% las filas transferidas.
 *     4) Aislamiento automático a 1 sucursal cuando `singleStore` consulta ventanas largas (`> 35` días) o rol `manager` local.
 *   - [2026-12-01] Alineación forense de tramos y determinismo de consultas:
 *     1) Desempates deterministas `.order('id', { ascending: true })` en paginación de `sales_daily_cache` e `inventory_orders`.
 *     2) Celdas y filas `negative_consumption` calculan `theoUnits` / `theoCostStoreUsd` sobre su tramo físico real `(t0, t1]` (`stSpanTheoUnits`) en vez de la ventana del filtro.
 *     3) `matchedSpanSalesUsd` usa el tramo modal (más frecuente) de carnes medidas cuando no hay Asada medida, evitando que un solo tramo 2d duplique ventas base.
 *   - [2026-11-25] Ronda 2 Calibración Forense Multimensual:
 *     1) Ancla canónica `resolveCanonicalTelescopingAnchor` (cubre viernes `-3d` en inicios de lunes), filtro de plantilla
 *        acotado a `order_type = 'daily'` (sin bolsas plásticas externas) e inclusión de llegadas `['daily', 'liquids']`.
 *     2) Síntesis exacta de tickets PMIX con partición por intervalos para modificadores `"No ..."` / `"Sin ..."` desde
 *        `modifier_guids` usando su conteo exacto de ocurrencias, `unit_price` unitario y soporte multi-paréntesis en Party Trays.
 *     3) Validación `isPmixCacheRowFinalized` + fallback vivo acotado (`maxLiveFallbackCalls = 15`), pesos históricos pre-`2026-07-24`,
 *        `inventory_price_history` a `endDate`, `bodegaRatio = 0.90` en alimentos de Bodega y denominador `% ventas` emparejado al tramo medido.
 *   - [2026-11-25] Calibraciones confirmadas por Carlos: `251W Cheesecake` y `253W Whole Cheese Cake` son postres
 *     externos TRACK_ONLY excluidos de Orden Diaria Bodega; `029W Queso Tortas/platos/Desayuno` permanece en
 *     `salsabar_benchmark` (95.5% facturado dentro de `271W Papelito Para Torta` en QBO; refuerzos ~4.5% con `bodegaRatio = 1.0`).
 *   - [2026-11-30] Calibración de márgenes de estatus (`TVF_STATUS_THRESHOLDS` en `lib/inventory/tvf-status-thresholds.ts`):
 *     margen simétrico puro `±1.0%` para `En Regla` (`-1.0% a +1.0%`), `< -1.0%` `Ahorro a Favor`,
 *     `+1.1% a +5.0%` `Atención` y `> +5.0%` `Exceso Crítico` aplicado de forma uniforme a productos,
 *     tarjetas de sucursales y ranking de 15 tiendas (sin pisos ocultos en USD).
 *   - [2026-12-01] Calibración en báscula digital vía `calcProteinPortionMetrics` / `getProteinScoopSpec`
 *     (`lib/inventory/scoop-weights.ts`): porciones reales, equivalencias en tacos/burritos, `tacoTargetOz`,
 *     `burritoTargetOz` y `comparisonNoteEs/En` usan los pesos objetivos exactos de cada proteína.
 *   - [2026-12-01] Soporte nativo de aislamiento estricto por zona/tienda (`allowedStoreIds`): cuando se recibe
 *     un subconjunto autorizado (Supervisores con 3–4 tiendas o Gerentes con 1 tienda), `storesCatalog`,
 *     `queriedStores`, `selectedStores`, `perStoreBreakdown` y `storeRows` quedan 100% acotados a ese alcance
 *     sin exponer ni consultar sucursales ajenas (`meta.accessScope: 'chain' | 'zone' | 'store'`).
 *   - [2026-12-02] Blindaje `ci_small` y paridad de modo Costo Bodega:
 *     1) Reemplazado `SELECT *` en `inventory_items` y `recipes` por columnas escalares explícitas.
 *     2) Lookback de `fetchConfirmedStoreTransfers` ampliado a `startDate - 35d` para cubrir el ritmo salsabar (`-28d`).
 *     3) Expuestos en `kpis` y `storeRows` los porcentajes y eficiencias en modo Bodega (`theoPctOfSalesBodega`,
 *        `physicalPctOfSalesBodega`, `variancePctOfSalesBodega`, `overallEfficiencyPctBodega`, `allTheoCostBodegaUsd`,
 *        `allPhysicalCostBodegaUsd`, `allDiffPctBodega`, `allEfficiencyPctBodega`).
 *   - [2026-12-05] Auditoría integral y blindaje de confiabilidad TVF:
 *     1) Denominadores `% de Venta Neta` por tienda y cadena calculados con ventas emparejadas por tramo exacto de cada insumo
 *        `Σ (itemCost_i / itemSpanSales_i) * 100`, incluyendo cualquier sucursal con insumos medidos (`allMeasuredItemsCount > 0`)
 *        y exponiendo `theoPctOfSalesBodega`, `physicalPctOfSalesBodega`, `excludedUnmeasuredTheoUsd`, `excludedNegativeTheoUsd`,
 *        `effectiveSpanStart/End`, `isSpanDifferentFromWindow`, `missingPmixDaysCount`, `pendingTransfersCount` y `warnings`.
 *     2) Guardia de cobertura PMIX por día (nunca tratar días sin PMIX como `0` teórico), lookback PMIX recortado a `startDate - 2`,
 *        fallback priorizado en `[startDate..endDate]` con `skipCache: false` (cero escrituras DB forzadas en GET) y respaldo de ventas
 *        netas vía `resolveFoodCostNetSales` + validación de `food_cost_daily_cache` vía `resolveCachedFoodCostDollars`.
 *     3) Paridad del motor salsabar/bebidas estacionales vía `calculateCausalMassBalanceFromSeries` (ventana 14d en Champurrado/Aguas,
 *        split entre semana/fin de semana, filtro de picos) eliminando el fallback fabricado `stSpanTheoUnits = physUsed`.
 *     4) Alcance puro de alimentos vía `isNonFoodCogsOrSupplyItem` + `FOOD_ONLY_LIQUIDS_ITEM_IDS` + plantilla diaria por sucursal,
 *        ratio Bodega empírico QBO `0.8333` (`023W`/`029W` = `1.0`), rechazo estricto de `null`/`""` en conteos, guardia contra
 *        conteos copiados (`phys=0` vs `theo >= $50`) y corte inmediato sin reintentos ante `57014/522/524/521`.
 *   - [2026-12-14] Homologación Stage A de `271W Papelito Para Torta` con `usage-sync.ts` y `variance-avt/route.ts`:
 *     resolución de sub-tacos de `Taco Plate` desde `modGuidCounts` (`useModGuidsForTacoPlate` + escalado a `3 * sliceQty`)
 *     y preservación del `guid` oficial en tokens parentéticos (ej. `Con Lechuga (In Store)` `c347ef71-4e88-4d08-b762-eb04b2605597`).
 *   - [2026-12-28] Reconocimiento de días festivos oficiales cerrados (`getOfficialStoreHolidaySchedule(d)?.is_closed`) con venta,
 *     órdenes, `gross_sales` y `labor_hours` exactamente `0` (no `null`) y `updated_at` finalizado en `sales_daily_cache`: se marcan
 *     en `coveredPmixStoreDates` antes de `fallbackQueue` para no quemar las 15 llamadas live a Toast ni marcar falsos `Sin Conteo`
 *     en Navidad (`12/25`), Viernes Santo o ventanas festivas (`/admin/food-cost/varianza`).
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { getProductMix } from '@/lib/toast-pmix'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import { calculateDailyOrderConsumption } from '@/lib/inventory/daily-order-consumption-engine'
import { calcProteinPortionMetrics, getProteinScoopSpec } from '@/lib/inventory/scoop-weights'
import {
  ACTIVE_PROTEIN_IDS,
  MEAT_COOKING_YIELDS,
  MEAT_DEFAULT_BAG_LBS,
  type ActiveProteinKey,
} from '@/lib/inventory/meat-allocation'
import {
  BAG_CUTOVER_DATE,
  BODEGA_COST_RATIO_BY_PROTEIN,
  evaluatePmixItemsForProtein,
  formatShortDateLabelEs,
  getHistoricalMeatBagLbs,
  isHumanPhysicalCountRow,
} from '@/lib/inventory/toast-meat-sold-resolver'
import {
  extractBaseMenuItemName,
  isTacoPlateMenuItem,
} from '@/lib/inventory/meat-dish-equivalence'
import { isPartyTrayMenuItem } from '@/lib/inventory/party-tray-guidelines'
import {
  calculateCausalMassBalanceFromSeries,
  isAutoCycleCountRecord,
  isHistoricalMassBalanceItem,
  type HistoricalCountPoint,
  type HistoricalDailySalesPoint,
  type HistoricalOrderArrivalPoint,
} from '@/lib/inventory/historical-mass-balance'
import {
  buildStoreItemDateNetTransferMap,
  fetchConfirmedStoreTransfers,
  fetchPendingStoreTransfersSummary,
} from '@/lib/inventory/store-transfers'
import {
  isPmixCacheRowFinalized,
  PMIX_SAFE_CHUNK_ROWS,
  readPmixDailyCacheChunked,
} from '@/lib/inventory/pmix-cache-reader'
import { reconcileStoreOrdersWithQbInvoices } from '@/lib/inventory/qb-shipped-reconciliation'
import {
  addDaysIso,
  buildLAInstant,
  diffCalendarDays,
  getBusinessDateLA,
  isInvalidFoodCostCacheRow,
  resolveCachedFoodCostDollars,
  resolveCanonicalTelescopingAnchor,
  resolveFoodCostNetSales,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  FOOD_ONLY_LIQUIDS_ITEM_IDS,
  isNonFoodCogsOrSupplyItem,
  PAPELITO_TORTA_ITEM_ID,
} from '@/lib/inventory/food-cost-item-scope'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { EXTERNAL_TRACK_ONLY_ITEM_IDS, isTrackOnlyOrderItem } from '@/app/inventory/orders/utils'
import {
  evaluateTvfStatusByPct,
  TVF_STATUS_THRESHOLDS,
  type TvfStatusThresholds,
  type VarianceHealthStatus,
} from '@/lib/inventory/tvf-status-thresholds'

export { TVF_STATUS_THRESHOLDS, type TvfStatusThresholds, type VarianceHealthStatus }

const PAPELITO_ITEM_ID = PAPELITO_TORTA_ITEM_ID
const CON_LECHUGA_IN_STORE_MOD_GUID = 'c347ef71-4e88-4d08-b762-eb04b2605597'
const SUB_TACO_MOD_GUIDS_TVF = new Set<string>([
  '6141b8b8-8707-4632-a837-81cfccffc0e6',
  'a29735c2-48a6-4f65-86c1-e2f27614f718',
  '87bbf158-caf5-4d15-b747-d8af3185c802',
  '2073726e-5ec6-417d-a6d2-ae367e663c04',
  '24d8b7d3-a261-42a3-bdbb-d44345d51548',
  'f6c84203-de05-485b-b1db-c80ff297d211',
  '51886888-6e37-477b-8147-9741c7145d0b',
  'f97a828f-18d0-48aa-ad0d-2b26d0ff59a1',
  '7b591175-fa2c-455a-83cf-2627cd11fcad',
  '805f478f-ccde-4f29-9382-cf2fbd52fb81',
  'b269208e-224e-4d32-b6b6-b5348a4e60e6',
  'cf155144-c32d-4e59-a8de-2df89174e5af',
  '7a6f5b1f-0ae1-4f32-b12b-db59a4f7ae2b',
  'd2cc407f-0e92-4fd3-8dcd-2b9f80e95ef9',
  '8d294851-8467-4f2f-8516-3a257a8dc303',
  '1bf17785-6d16-453f-b456-4ba6db53ad32',
  '51e161dc-41cb-4c5c-a3a4-4b16f936bbad',
  '5bcb26d6-53ee-4c9c-9f72-bf66faba53bd',
])
// Postres externos TRACK_ONLY (no se despachan vía Orden Diaria Bodega) y duplicados de catálogo
const EXTRA_TRACK_ONLY_DESSERT_IDS = new Set<string>([
  '8ba55664-5ca9-4886-8ac8-acf1fd070713', // 251W Cheesecake
  'df79c42c-7219-4563-8501-6acc1116238f', // 251W Cheese cake
  '2e53d7a5-67ff-4247-83cf-1d976650a9bf', // 253W Whole Cheese Cake
])
const EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS = new Set<string>([...EXTRA_TRACK_ONLY_DESSERT_IDS])
// SKUs directos sin margen interno de Bodega (PurchaseCost == UnitPrice en QBO -> bodegaRatio = 1.0)
const DIRECT_PARITY_BODEGA_SKUS = new Set<string>(['023W', '029W', '251W', '253W'])
// Ratio empírico QBO Bodega/Tienda para abarrotes no cárnicos (1 / 1.2 = 0.8333)
const NON_MEAT_BODEGA_FALLBACK_RATIO = 0.8333
const NON_FOOD_PLASTIC_BAG_SKUS = new Set(['316W', '317W', '150I05'])
const NON_FOOD_POS_GUIDS = new Set([
  'd8f4d7cc-e98c-4953-babc-cbb05e96a33d', // Policia (descuento/cortesía sin comida propia)
  '0c592b57-dc09-4e81-8822-79ee02e9ef24', // Nota abierta / instrucción libre Toast
])

const PROTEIN_ID_TO_KEY = new Map<string, ActiveProteinKey>(
  (Object.entries(ACTIVE_PROTEIN_IDS) as Array<[ActiveProteinKey, string]>).map(([k, id]) => [id, k])
)

export type ExecutiveDishFamilyKey =
  | 'tacos'
  | 'burritos'
  | 'quesadillas'
  | 'mulitas'
  | 'sopes'
  | 'tortas'
  | 'plates_breakfast_nachos'
  | 'party_trays_lbs'
  | 'sides_extras'
  | 'aguas_drinks_desserts'

export type ExecutiveProductCategory =
  | 'meats'
  | 'tortillas_bread'
  | 'dairy_avocado'
  | 'rice_beans_kitchen'
  | 'aguas_champurrado'
  | 'salsas_produce_packaging'


export interface ExecutiveDishTopItem {
  itemName: string
  ordersSold: number
  exactUnitsServed: number
  netSalesUsd: number
}

export interface ExecutiveDishFamilySummary {
  familyKey: ExecutiveDishFamilyKey
  ordersSold: number
  exactUnitsServed: number
  netSalesUsd: number
  meatCookedLbs: number
  meatRawLbs: number
  shareOfSalesPct: number
  topItems: ExecutiveDishTopItem[]
}

export interface ProductPerStoreCell {
  storeId: number
  storeName: string
  hasMeasuredSpan: boolean
  spanDays: number
  t0: string | null
  t1: string | null
  openingUnits: number | null
  arrivedUnits: number
  transferNetUnits: number
  closingUnits: number | null
  invoiceNumbers: string[]
  theoUnits: number
  physicalUnits: number | null
  diffUnits: number | null
  diffUnitsPerDay: number | null
  diffPct: number | null
  theoCostStoreUsd: number
  theoCostBodegaUsd?: number
  physicalCostStoreUsd: number | null
  physicalCostBodegaUsd?: number | null
  diffCostStoreUsd: number | null
  diffCostBodegaUsd: number | null
  realOzPerTaco: number | null
  equivTacosDiff: number | null
  hasMissingPmixDay?: boolean
  isCopyPasteSuspect?: boolean
  status: VarianceHealthStatus
}

export interface ExecutiveProductComparisonRow {
  itemId: string
  sku: string
  name: string
  category: ExecutiveProductCategory
  isMeat: boolean
  proteinKey: ActiveProteinKey | null
  measurementMode: 'pos_recipe' | 'salsabar_benchmark'
  unitLabelEs: string
  unitLabelEn: string
  packSizeQty: number
  baseMeasure: string
  yieldPct: number
  unitCostStoreUsd: number
  unitCostBodegaUsd: number
  relatedDishesEs: string
  relatedDishesEn: string
  hasMeasuredSpan: boolean
  measuredStoresCount: number
  negativeStoresCount?: number
  spanDaysAvg: number
  anchorStart: string | null
  anchorEnd: string | null
  openingUnits: number
  arrivedUnits: number
  transferNetUnits: number
  closingUnits: number
  invoiceNumbers: string[]
  theoWindowUnits: number
  theoUnits: number
  theoBaseQty: number
  theoCookedLbs: number | null
  theoCostStoreUsd: number
  theoCostBodegaUsd: number
  physicalUnits: number
  physicalBaseQty: number
  physicalCookedLbsEquiv: number | null
  physicalCostStoreUsd: number
  physicalCostBodegaUsd: number
  diffUnits: number
  diffUnitsPerDay: number
  diffBaseQty: number
  diffPct: number | null
  efficiencyPct: number | null
  diffCostStoreUsd: number
  diffCostBodegaUsd: number
  equivTacos15Oz: number | null
  equivBurritos6Oz: number | null
  realAvgOzPerTaco: number | null
  realAvgOzPerBurrito: number | null
  tacoTargetOz?: number | null
  burritoTargetOz?: number | null
  comparisonNoteEs: string
  comparisonNoteEn: string
  status: VarianceHealthStatus
  perStoreBreakdown: ProductPerStoreCell[]
}

export interface ExecutiveStoreComparisonRow {
  storeId: number
  storeName: string
  netSalesUsd: number
  orderCount: number
  tacosSold: number
  burritosSold: number
  tortasSold: number
  quesadillasMulitasSopesSold: number
  platesNachosTraysSold: number
  meatsMeasuredCount: number
  meatsTheoBags: number
  meatsPhysicalBags: number
  meatsDiffBags: number
  meatsTheoRawLbs: number
  meatsPhysicalRawLbs: number
  meatsDiffRawLbs: number
  meatsDiffPct: number | null
  meatsTheoCostStoreUsd: number
  meatsTheoCostBodegaUsd: number
  meatsPhysicalCostStoreUsd: number
  meatsPhysicalCostBodegaUsd: number
  meatsDiffCostStoreUsd: number
  meatsDiffCostBodegaUsd: number
  meatsEquivTacosDiff: number
  asadaRealOzPerTaco: number | null
  allMeasuredItemsCount: number
  negativeItemsCount?: number
  allTheoCostStoreUsd: number
  allTheoCostBodegaUsd: number
  allPhysicalCostStoreUsd: number
  allPhysicalCostBodegaUsd: number
  allDiffCostStoreUsd: number
  allDiffCostBodegaUsd: number
  matchedSpanSalesUsd: number
  ventasFoodCostUsd: number
  ventasFoodCostPct: number | null
  theoPctOfSales: number | null
  physicalPctOfSales: number | null
  theoPctOfSalesBodega?: number | null
  physicalPctOfSalesBodega?: number | null
  excludedUnmeasuredTheoUsd?: number
  excludedNegativeTheoUsd?: number
  spanDaysPrimary?: number | null
  effectiveSpanStart?: string | null
  effectiveSpanEnd?: string | null
  missingPmixDaysCount?: number
  allDiffPct: number | null
  allDiffPctBodega: number | null
  allEfficiencyPct: number | null
  allEfficiencyPctBodega: number | null
  status: VarianceHealthStatus
}

export interface ExecutiveTheoreticalVsPhysicalReport {
  meta: {
    storeId: string
    storeNumericId: number | null
    storeName: string
    startDate: string
    endDate: string
    rangeLabelEs: string
    windowDays: number
    todayBusinessDateLA: string
    netSalesUsd: number
    orderCount: number
    measuredStoresCount: number
    totalActiveStoresCount: number
    statusThresholds: TvfStatusThresholds
    accessScope?: 'chain' | 'zone' | 'store'
    allowedStoreCount?: number
    effectiveSpanStart?: string | null
    effectiveSpanEnd?: string | null
    isSpanDifferentFromWindow?: boolean
    missingPmixDaysCount?: number
    pendingTransfersCount?: number
    warnings?: string[]
  }
  storesCatalog: Array<{ id: number; name: string; code: string }>
  kpis: {
    totalFoodUnitsSold: number
    tacosTotalSold: number
    burritosTotalSold: number
    tortasTotalSold: number
    quesadillasTotalSold: number
    mulitasTotalSold: number
    sopesTotalSold: number
    platesBreakfastNachosSold: number
    partyTraysAndLbsSold: number
    sidesExtrasSold: number
    aguasDrinksDessertsSold: number
    ventasFoodCostUsd: number
    ventasFoodCostPct: number | null
    ventasPackagingCostUsd: number
    ventasPackagingPct: number | null
    ventasFoodCostSalesUsd: number
    matchedSpanSalesUsd: number
    theoCostStoreUsd: number
    theoCostBodegaUsd: number
    posRecipeTheoCostStoreUsd: number
    posRecipeTheoCostBodegaUsd?: number
    salsabarTheoCostStoreUsd: number
    salsabarTheoCostBodegaUsd?: number
    posRecipeTheoPctOfSales: number
    posRecipeTheoPctOfSalesBodega?: number
    salsabarTheoPctOfSales: number
    salsabarTheoPctOfSalesBodega?: number
    excludedUnmeasuredTheoUsd?: number
    excludedNegativeTheoUsd?: number
    missingPmixDaysCount?: number
    pendingTransfersCount?: number
    warnings?: string[]
    theoPctOfSales: number
    theoPctOfSalesBodega: number
    physicalCostStoreUsd: number
    physicalCostBodegaUsd: number
    physicalPctOfSales: number
    physicalPctOfSalesBodega: number
    varianceCostStoreUsd: number
    varianceCostBodegaUsd: number
    variancePctOfSales: number
    variancePctOfSalesBodega: number
    overallEfficiencyPct: number | null
    overallEfficiencyPctBodega: number | null
    meatsSummary: {
      theoBags: number
      physicalBags: number
      diffBags: number
      theoRawLbs: number
      physicalRawLbs: number
      diffRawLbs: number
      theoCookedLbs: number
      physicalCookedLbsEquiv: number
      theoCostStoreUsd: number
      theoCostBodegaUsd: number
      physicalCostStoreUsd: number
      physicalCostBodegaUsd: number
      diffCostStoreUsd: number
      diffCostBodegaUsd: number
      equivTacos15Oz: number
      equivBurritos6Oz: number
    }
  }
  dishFamilies: ExecutiveDishFamilySummary[]
  productRows: ExecutiveProductComparisonRow[]
  storeRows: ExecutiveStoreComparisonRow[]
}

// ── Caché ligero de catálogos (TTL 5 min) + deduplicación in-flight ──
type StaticCatalogSnapshot = {
  expiresAt: number
  stores: any[]
  invItems: any[]
  recipes: any[]
  menuItems: any[]
  templateItemIds: Set<string>
  storeDailyTemplateByStore: Map<number, Set<string>>
  externalSupplierItemIds: Set<string>
  priceHistoryByItemId: Map<string, Array<{ effectiveMs: number; cost: number; qpu: number }>>
}
let cachedStaticCatalog: StaticCatalogSnapshot | null = null
let staticCatalogInFlight: Promise<StaticCatalogSnapshot> | null = null

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) / 100
}

function round1(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 10) / 10
}

function normalize(val: unknown): string {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function isFatalServerProtectionError(error: any): boolean {
  const code = String(error?.code || '')
  const status = Number(error?.status || 0)
  const msg = String(error?.message || error || '').toLowerCase()
  if (code === '57014') return true
  if (status === 521 || status === 522 || status === 524 || status === 502 || status === 503 || status === 504) {
    return true
  }
  return /(?:57014|statement\s*timeout|canceling\s+statement|cloudflare|522|524|521|upstream\s+request\s+timeout|connection\s+terminated)/i.test(
    msg
  )
}

async function fetchAllPaginated<T>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
  pageSize = 1000
): Promise<T[]> {
  const out: T[] = []
  for (let offset = 0; offset < 150_000; offset += pageSize) {
    let lastErr: any = null
    let batch: T[] | null = null
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { data, error } = await buildQuery(offset, offset + pageSize - 1)
      if (!error) {
        batch = data || []
        lastErr = null
        break
      }
      lastErr = error
      // Ley #4 server-db-protection.md: NUNCA reintentar ante 57014/522/524/521 (evitar retry-piling en ci_small)
      if (isFatalServerProtectionError(error)) {
        break
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 350))
      }
    }
    if (lastErr) throw new Error(lastErr.message || String(lastErr))
    if (!batch || batch.length === 0) break
    out.push(...batch)
    if (batch.length < pageSize) break
  }
  return out
}

function isNonFoodUniformOrJanitorialItem(item: {
  id: string
  sku?: string | null
  name: string
  is_bodega?: boolean | null
}): boolean {
  const idStr = String(item.id || '')
  if (idStr === PAPELITO_ITEM_ID) return false
  if (
    EXTERNAL_TRACK_ONLY_ITEM_IDS.has(idStr) ||
    EXTRA_TRACK_ONLY_DESSERT_IDS.has(idStr) ||
    isTrackOnlyOrderItem({ id: idStr, name: item.name }) ||
    isNonFoodCogsOrSupplyItem({ id: idStr, name: item.name })
  ) {
    return true
  }
  const skuUpper = String(item.sku || '').trim().toUpperCase()
  if (skuUpper && NON_FOOD_PLASTIC_BAG_SKUS.has(skuUpper)) return true
  const n = normalize(item.name)
  if (/^(?:whole\s+)?(?:flan|cheese\s*cake)$/.test(n)) return true
  if (
    /\b(?:camisas?|chamarras?|polos?|shift\s*leader|team\s*members|gorras?|aprons?|hairnets?|face\s*masks?|wetmop|mop\s*head|glass\s*cleaner|grill\s*bright|pink\s*filter|lemon\s*oil|dermaclean|graffiti|scotch\s*brite|pads?(?:\s*mco)?|hand\s*sanitizer|printer\s*paper|papel\s*termico|thermal\s*label|trash\s*bags?|mil\s*bags?|bolsa\s*agua\s*uber|cover\s*para\s*taco|catering\s*box|galones\s*vacios)\b/.test(
      n
    )
  ) {
    return true
  }
  return false
}

function classifyProductCategory(item: { id: string; name: string }, isMeat: boolean): ExecutiveProductCategory {
  if (isMeat) return 'meats'
  const n = normalize(item.name)
  if (/\b(?:milane[sz]a|jamon|salchicha)\b/.test(n)) return 'meats'
  if (/\b(?:tortilla|mulita|telera|sopes?|quesadilla\s*bodega)\b/.test(n)) return 'tortillas_bread'
  if (/\b(?:queso|cheese|crema|aguacate|mayonesa)\b/.test(n)) return 'dairy_avocado'
  if (/\b(?:arroz|frijol|huevo|lard|manteca)\b/.test(n)) return 'rice_beans_kitchen'
  if (/\b(?:horchata|jamaica|pina|tamarindo|champurrado|cafe|agua\s*gavilan|agua\s*para\s*los\s*clientes)\b/.test(n)) {
    return 'aguas_champurrado'
  }
  return 'salsas_produce_packaging'
}

function classifyAllMenuDishFamily(rawItemName: string, guid?: string | null): {
  familyKey: ExecutiveDishFamilyKey
  subUnitsMultiplier: number
  isFoodOrDrink: boolean
} {
  const cleanGuid = String(guid || '').trim().toLowerCase()
  if (cleanGuid && NON_FOOD_POS_GUIDS.has(cleanGuid)) {
    return { familyKey: 'sides_extras', subUnitsMultiplier: 0, isFoodOrDrink: false }
  }
  const fullNorm = normalize(rawItemName)
  const baseNorm = normalize(extractBaseMenuItemName(rawItemName))
  if (
    !baseNorm ||
    /^(?:empleado|policia|borrar|pu|p\s+u|test\s*item|separator|separador|add\s*value|bolsa\s*apa[rd]te|coffee\s*mate|splenda|sugar|azucar|creamer)$/.test(
      baseNorm
    )
  ) {
    return { familyKey: 'sides_extras', subUnitsMultiplier: 0, isFoodOrDrink: false }
  }

  // Charolas de puro arroz/frijol (0 lb carne) van a acompañamientos/extras
  if (/^(?:half|full)\s*tray\s*(?:beans?|rice|frijol(?:es)?|arroz)\b/.test(baseNorm)) {
    return { familyKey: 'sides_extras', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }

  if (
    isPartyTrayMenuItem(rawItemName, guid) ||
    /\b\d+(?:\.\d+)?\s*lbs?\s*(?:meat|carne|asada|pastor|pollo|chicken|cabeza|lengua|carnitas|chorizo|buche)\b/.test(baseNorm) ||
    /\b(?:meat|carne|asada|pastor|pollo|chicken|cabeza|lengua|carnitas|chorizo|buche)\s+\d+(?:\.\d+)?\s*lbs?\b/.test(baseNorm) ||
    /\b\d+(?:\.\d+)?\s*lbs?\s*meat\b/.test(fullNorm) ||
    /\b(?:party\s*trays?|fiesta\s*platters?|charolas?|catering\s*meat|carne\s*por\s*libra|half\s*tray|full\s*tray)\b/.test(baseNorm) ||
    /^(?:carne\s+)?(?:asada|pastor|pollo|chicken|cabeza|lengua|carnitas|chorizo|buche)$/.test(baseNorm)
  ) {
    return { familyKey: 'party_trays_lbs', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }

  if (isTacoPlateMenuItem(rawItemName)) {
    return { familyKey: 'tacos', subUnitsMultiplier: 3, isFoodOrDrink: true }
  }
  if (/\btacos?\b/.test(baseNorm) && !/\bcover\b/.test(baseNorm)) {
    const m = baseNorm.match(/\b(\d+)\s*tacos?\b/)
    return { familyKey: 'tacos', subUnitsMultiplier: m ? Math.max(1, Number(m[1])) : 1, isFoodOrDrink: true }
  }
  if (/\bburritos?\b/.test(baseNorm)) {
    return { familyKey: 'burritos', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  if (/\bquesadillas?\b/.test(baseNorm)) {
    return { familyKey: 'quesadillas', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  if (/\bmulitas?\b/.test(baseNorm)) {
    return { familyKey: 'mulitas', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  if (/\bsopes?\b/.test(baseNorm)) {
    return { familyKey: 'sopes', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  if (/\btortas?\b/.test(baseNorm)) {
    return { familyKey: 'tortas', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  if (
    /\b(?:horchata|jamaica|pina|tamarindo|champurrado|coke|coca|pepsi|sprite|fanta|diet|dr\s*pepper|root\s*beer|squirt|manzanita|soda|refresco|fountain|agua\s*fresca|lemonade|limonada|iced?\s*tea|coffee|cafe|water|agua|jugo|juice|milk|leche|bottle|jarrito|sidral|sangria|mexican\s*coke|flan|cheesecake)\b/.test(
      baseNorm
    )
  ) {
    return { familyKey: 'aguas_drinks_desserts', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  const isNachoDish =
    (/\bnachos?\b/.test(baseNorm) || /\bsuper\s*nachos\b/.test(fullNorm)) &&
    !/\bnacho\s*cheese\b/.test(baseNorm)
  if (
    isNachoDish ||
    /\b(?:plato|plate|huevos?|chilaquiles?|machaca|omelet(?:te)?|side\s*(?:order\s*)?carne)\b/.test(baseNorm)
  ) {
    return { familyKey: 'plates_breakfast_nachos', subUnitsMultiplier: 1, isFoodOrDrink: true }
  }
  return { familyKey: 'sides_extras', subUnitsMultiplier: 1, isFoodOrDrink: true }
}

function buildUnitLabels(inv: any, isPapelito: boolean, proteinKey: ActiveProteinKey | null): {
  es: string
  en: string
  packSizeQty: number
  baseMeasure: string
} {
  if (isPapelito) {
    return { es: 'piezas (prep. torta)', en: 'pcs (torta prep)', packSizeQty: 1, baseMeasure: 'pza' }
  }
  if (proteinKey) {
    const lbs = MEAT_DEFAULT_BAG_LBS[proteinKey]
    if (lbs < 1) {
      const oz = Math.round(lbs * 16)
      return {
        es: `bolsitas (${oz} oz)`,
        en: `pouches (${oz} oz)`,
        packSizeQty: lbs,
        baseMeasure: 'lb',
      }
    }
    return {
      es: `bolsas (${lbs} lb)`,
      en: `bags (${lbs} lb)`,
      packSizeQty: lbs,
      baseMeasure: 'lb',
    }
  }
  const qpu = Number(inv.quantity_per_unit || 1)
  const um = String(inv.unit_measure || 'pza')
  const n = normalize(inv.name)
  if (um === 'gal' || /gallon|galon/i.test(String(inv.unit_type || ''))) {
    return { es: 'galones', en: 'gallons', packSizeQty: qpu || 1, baseMeasure: 'gal' }
  }
  if (/tortilla.*60ct/.test(n)) return { es: 'paquetes (60 pza)', en: 'packs (60 pcs)', packSizeQty: 60, baseMeasure: 'pza' }
  if (/13.*flour/.test(n)) return { es: 'paquetes (12 pza)', en: 'packs (12 pcs)', packSizeQty: 12, baseMeasure: 'pza' }
  if (/regular\s*8\s*in/.test(n)) return { es: 'paquetes (12 pza)', en: 'packs (12 pcs)', packSizeQty: 12, baseMeasure: 'pza' }
  if (/mulitas/.test(n)) return { es: 'paquetes (12 pares)', en: 'packs (12 pairs)', packSizeQty: 12, baseMeasure: 'par' }
  if (/quesadilla\s*bodega/.test(n)) return { es: 'paquetes (12 pza)', en: 'packs (12 pcs)', packSizeQty: 12, baseMeasure: 'pza' }
  if (/sopes/.test(n)) return { es: 'paquetes (12 pza)', en: 'packs (12 pcs)', packSizeQty: 12, baseMeasure: 'pza' }
  if (/teleras/.test(n)) return { es: 'paquetes (6 pza)', en: 'packs (6 pcs)', packSizeQty: 6, baseMeasure: 'pza' }
  if (/tortilla\s*nachos/.test(n)) return { es: 'bolsas (4.5 oz)', en: 'bags (4.5 oz)', packSizeQty: 1, baseMeasure: 'bolsa' }
  if (/amarillo\s*cheese/.test(n)) return { es: 'cajas (440 oz)', en: 'cases (440 oz)', packSizeQty: 440, baseMeasure: 'oz' }
  if (/huevo\b/.test(n) && qpu >= 100) return { es: 'cajas (180 pza)', en: 'cases (180 pcs)', packSizeQty: 180, baseMeasure: 'pza' }
  if (/milane[sz]a/.test(n)) return { es: 'bolsas (20 pza)', en: 'bags (20 pcs)', packSizeQty: 20, baseMeasure: 'pza' }
  if (/aguacate/.test(n)) return { es: 'bolsas (2 lb)', en: 'bags (2 lb)', packSizeQty: 2, baseMeasure: 'lb' }
  if (/salsa\s*huevos?\s*rancheros?/.test(n)) return { es: 'bolsas (2.3 lb)', en: 'bags (2.3 lb)', packSizeQty: 2.3, baseMeasure: 'lb' }
  if (/bolsa\s*crema/.test(n)) return { es: 'bolsas (1.5 lb)', en: 'bags (1.5 lb)', packSizeQty: 1.5, baseMeasure: 'lb' }
  if (/arroz/.test(n)) return { es: 'bolsas (5 lb)', en: 'bags (5 lb)', packSizeQty: 5, baseMeasure: 'lb' }
  if (/frijol\s*(?:molido|entero)/.test(n)) return { es: 'bolsas (10 lb)', en: 'bags (10 lb)', packSizeQty: 10, baseMeasure: 'lb' }
  if (/queso\s*rayado/.test(n)) return { es: 'bolsas (2 lb)', en: 'bags (2 lb)', packSizeQty: 2, baseMeasure: 'lb' }
  if (um === 'lb') return { es: `bolsas (${qpu} lb)`, en: `bags (${qpu} lb)`, packSizeQty: qpu, baseMeasure: 'lb' }
  if (um === 'oz') return { es: `bolsas (${qpu} oz)`, en: `bags (${qpu} oz)`, packSizeQty: qpu, baseMeasure: 'oz' }
  if (qpu > 1) return { es: `cajas/paq (${qpu} pza)`, en: `cases/packs (${qpu} pcs)`, packSizeQty: qpu, baseMeasure: 'pza' }
  return { es: 'unidades', en: 'units', packSizeQty: 1, baseMeasure: um }
}

function evaluateHealthStatus(params: {
  hasMeasuredSpan: boolean
  diffPct: number | null
  diffUnits?: number | null
  diffCostStoreUsd?: number | null
  isChainAggregate?: boolean
  hasPhysicalUsageWithoutTheo?: boolean
  isZeroExactMatch?: boolean
  isNegativeConsumption?: boolean
}): VarianceHealthStatus {
  return evaluateTvfStatusByPct(
    {
      hasMeasuredSpan: params.hasMeasuredSpan,
      diffPct: params.diffPct,
      diffUnits: params.diffUnits,
      diffCostStoreUsd: params.diffCostStoreUsd,
      isChainAggregate: params.isChainAggregate,
      hasPhysicalUsageWithoutTheo: params.hasPhysicalUsageWithoutTheo,
      isZeroExactMatch: params.isZeroExactMatch,
      isNegativeConsumption: params.isNegativeConsumption,
    },
    TVF_STATUS_THRESHOLDS
  )
}

async function getStaticCatalog(forceRefresh = false): Promise<StaticCatalogSnapshot> {
  if (!forceRefresh && cachedStaticCatalog && cachedStaticCatalog.expiresAt > Date.now()) {
    return cachedStaticCatalog
  }
  if (!forceRefresh && staticCatalogInFlight) {
    return staticCatalogInFlight
  }

  const loader = (async (): Promise<StaticCatalogSnapshot> => {
    const supabase = await getSupabaseAdminClient()
    const storesRes = await supabase
      .from('stores')
      .select('id, name, code, external_id, supervisor_id, supervisor_name, is_active')
      .eq('is_active', true)
      .order('id', { ascending: true })
    if (storesRes.error) throw new Error(storesRes.error.message)

    const invItems = await fetchAllPaginated<any>((f, t) =>
      supabase
        .from('inventory_items')
        .select(
          'id, sku, name, unit_type, unit_measure, quantity_per_unit, yield_percent, purchase_unit_cost, is_bodega, order_rounding_rule, excel_reference'
        )
        .order('id')
        .range(f, t)
    )
    const recipes = await fetchAllPaginated<any>((f, t) =>
      supabase
        .from('recipes')
        .select('id, toast_menu_item_guid, inventory_item_id, quantity, unit, type')
        .order('id')
        .range(f, t)
    )
    const menuItems = await fetchAllPaginated<any>((f, t) =>
      supabase.from('toast_menu_items').select('guid, name').order('guid').range(f, t)
    )
    const [templateRows, supplierMappings, priceHistoryRows] = await Promise.all([
      fetchAllPaginated<any>((f, t) =>
        supabase
          .from('store_order_template')
          .select('id, store_id, inventory_item_id')
          .eq('order_type', 'daily')
          .order('id', { ascending: true })
          .range(f, t)
      ),
      fetchAllPaginated<any>((f, t) =>
        supabase
          .from('supplier_item_mappings')
          .select('id, master_item_id')
          .not('master_item_id', 'is', null)
          .order('master_item_id', { ascending: true })
          .order('id', { ascending: true })
          .range(f, t)
      ),
      fetchAllPaginated<any>((f, t) =>
        supabase
          .from('inventory_price_history')
          .select('id, inventory_item_id, purchase_unit_cost, quantity_per_unit, effective_date')
          .order('effective_date', { ascending: true })
          .order('id', { ascending: true })
          .range(f, t)
      ),
    ])

    const templateItemIds = new Set<string>()
    const storeDailyTemplateByStore = new Map<number, Set<string>>()
    for (const r of templateRows) {
      const iid = String(r.inventory_item_id || '')
      if (!iid) continue
      templateItemIds.add(iid)
      const stNum = Number(r.store_id)
      if (Number.isFinite(stNum) && stNum > 0) {
        let sSet = storeDailyTemplateByStore.get(stNum)
        if (!sSet) {
          sSet = new Set<string>()
          storeDailyTemplateByStore.set(stNum, sSet)
        }
        sSet.add(iid)
      }
    }
    for (const id of Object.values(ACTIVE_PROTEIN_IDS)) {
      templateItemIds.add(id)
      for (const sSet of storeDailyTemplateByStore.values()) sSet.add(id)
    }
    // Incluir explícitamente los 6 insumos alimenticios/bebidas de orden 'liquids' (Cafés, Viva Lard, Aguas)
    for (const id of FOOD_ONLY_LIQUIDS_ITEM_IDS) {
      templateItemIds.add(id)
    }

    const externalSupplierItemIds = new Set<string>([
      ...supplierMappings.map((sm: any) => String(sm.master_item_id || '').trim()).filter(Boolean),
      ...EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS,
    ])

    const priceHistoryByItemId = new Map<string, Array<{ effectiveMs: number; cost: number; qpu: number }>>()
    for (const ph of priceHistoryRows) {
      const iid = String(ph.inventory_item_id || '')
      const effMs = Date.parse(String(ph.effective_date || ''))
      const cost = Number(ph.purchase_unit_cost || 0)
      const qpu = Number(ph.quantity_per_unit || 0)
      if (!iid || !Number.isFinite(effMs) || cost <= 0) continue
      const arr = priceHistoryByItemId.get(iid) || []
      arr.push({ effectiveMs: effMs, cost, qpu })
      priceHistoryByItemId.set(iid, arr)
    }

    const snapshot: StaticCatalogSnapshot = {
      expiresAt: Date.now() + 5 * 60 * 1000,
      stores: (storesRes.data || []).filter((s: any) => Boolean(s.external_id)),
      invItems,
      recipes,
      menuItems,
      templateItemIds,
      storeDailyTemplateByStore,
      externalSupplierItemIds,
      priceHistoryByItemId,
    }
    cachedStaticCatalog = snapshot
    return snapshot
  })()

  if (!forceRefresh) {
    staticCatalogInFlight = loader
  }
  try {
    return await loader
  } finally {
    if (staticCatalogInFlight === loader) {
      staticCatalogInFlight = null
    }
  }
}

export async function computeExecutiveTheoreticalVsPhysicalReport(params: {
  rawStoreId: string
  startDate: string
  endDate: string
  reconcileQb?: boolean
  includeChainBenchmark?: boolean
  allowedStoreIds?: number[]
  forceRefresh?: boolean
}): Promise<ExecutiveTheoreticalVsPhysicalReport> {
  const supabase = await getSupabaseAdminClient()
  const todayLA = getBusinessDateLA()
  const catalog = await getStaticCatalog(Boolean(params.forceRefresh))
  const warnings: string[] = []
  const addWarning = (msg: string) => {
    const clean = msg.trim()
    if (clean && !warnings.includes(clean)) warnings.push(clean)
  }

  const allStoresSorted = sortStoresAlphabetically(
    catalog.stores.map((s: any) => ({
      id: Number(s.id),
      rawName: String(s.name),
      name: formatStoreDisplayName({ id: s.id, name: s.name }) || String(s.name),
      code: String(s.code || ''),
      external_id: String(s.external_id),
    })),
    (s) => s.name,
    { pinSpecialFirst: false }
  )

  const allowedStoreSet = Array.isArray(params.allowedStoreIds)
    ? new Set<number>(params.allowedStoreIds.map(Number).filter((n) => Number.isFinite(n) && n > 0))
    : null

  const scopedStores = allowedStoreSet
    ? allStoresSorted.filter((s) => allowedStoreSet.has(s.id))
    : allStoresSorted

  if (scopedStores.length === 0) {
    throw new Error('Acceso denegado: Usuario sin sucursales activas autorizadas.')
  }

  const accessScope: 'chain' | 'zone' | 'store' = !allowedStoreSet
    ? 'chain'
    : scopedStores.length === 1
      ? 'store'
      : 'zone'

  const cleanStoreParam = (params.rawStoreId || 'all').trim()
  let selectedStores = scopedStores
  let singleStore: (typeof allStoresSorted)[number] | null = null

  if (scopedStores.length === 1) {
    const onlyStore = scopedStores[0]
    if (cleanStoreParam && cleanStoreParam.toLowerCase() !== 'all') {
      const matchesOnly =
        String(onlyStore.id) === cleanStoreParam ||
        onlyStore.external_id.toLowerCase() === cleanStoreParam.toLowerCase() ||
        normalize(onlyStore.name) === normalize(cleanStoreParam) ||
        normalize(onlyStore.rawName) === normalize(cleanStoreParam)
      if (!matchesOnly) {
        throw new Error(`Acceso denegado: Sucursal fuera de tu alcance (${cleanStoreParam})`)
      }
    }
    singleStore = onlyStore
    selectedStores = [onlyStore]
  } else if (cleanStoreParam.toLowerCase() !== 'all') {
    const found = scopedStores.find(
      (s) =>
        String(s.id) === cleanStoreParam ||
        s.external_id.toLowerCase() === cleanStoreParam.toLowerCase() ||
        normalize(s.name) === normalize(cleanStoreParam) ||
        normalize(s.rawName) === normalize(cleanStoreParam)
    )
    if (!found) {
      throw new Error(
        allowedStoreSet
          ? `Acceso denegado: Sucursal fuera de tu alcance (${cleanStoreParam})`
          : `Store not found: ${cleanStoreParam}`
      )
    }
    singleStore = found
    selectedStores = [found]
  }

  const startDate = params.startDate
  const endDate = params.endDate
  const windowDays = Math.max(1, diffCalendarDays(startDate, endDate) + 1)

  // Cuando se consulta una sola tienda por más de 35 días (hasta 65 días) o sin benchmark comparativo,
  // acotar la consulta exclusivamente a esa tienda para reducir el volumen leído en PostgreSQL.
  // Para supervisores (`zone`) y gerentes (`store`), `queriedStores` JAMÁS excede `scopedStores`.
  const queriedStores =
    singleStore && (windowDays > 35 || params.includeChainBenchmark === false)
      ? [singleStore]
      : scopedStores

  // Reconciliar facturas QBO con UNA sola llamada global/por-tienda (cero fan-out de 15× en paralelo)
  if (params.reconcileQb !== false && queriedStores.length > 0 && endDate >= addDaysIso(todayLA, -45)) {
    try {
      const qbRes: any = await reconcileStoreOrdersWithQbInvoices({
        storeId: queriedStores.length === 1 ? queriedStores[0].id : undefined,
        lookbackDays: Math.min(35, Math.max(7, diffCalendarDays(startDate, todayLA) + 5)),
        forceResync: Boolean(params.forceRefresh),
      })
      if (qbRes?.skipped && (qbRes?.error || /^qb_http_/i.test(String(qbRes?.reason || '')))) {
        addWarning('Conciliación con QuickBooks omitida temporalmente; las entregas recientes pueden mostrar cantidades estimadas.')
      }
    } catch (qbErr) {
      console.warn('[ExecutiveTVF] Reconciliación QBO omitida por error transitorio:', qbErr)
      addWarning('Conciliación con QuickBooks omitida temporalmente por error transitorio; las entregas recientes pueden reflejar estimados.')
    }
  }

  // Ventana corta (-4d) para anclas t0 de conteos/órdenes; ventana PMIX acotada a -2d (primer día alcanzable en (t0, t1]);
  // ventana histórica escalar (-45d) exclusiva para el motor causal salsabar/bebidas (14d estacional / 28d-42d salsabar).
  const histLookbackStart = addDaysIso(startDate, -45)
  const anchorLookbackStart = addDaysIso(startDate, -4)
  const pmixLookbackStart = addDaysIso(startDate, -2)
  const histMassOnlyEnd = addDaysIso(anchorLookbackStart, -1)

  const queriedStoreNumericIds = queriedStores.map((s) => s.id)
  const queriedStoreExternalIds = queriedStores.map((s) => s.external_id)
  const queriedStoreTextIds = Array.from(
    new Set([...queriedStoreNumericIds.map(String), ...queriedStoreExternalIds])
  )
  const storeByExternalId = new Map(queriedStores.map((s) => [s.external_id, s]))

  // 1. Preparar catálogo elegible (~45 insumos alimenticios) y subconjunto salsabar (~9 insumos) ANTES de consultar DB
  const invById = new Map<string, any>(catalog.invItems.map((i: any) => [String(i.id), i]))
  const eligibleItemIds = Array.from(catalog.templateItemIds).filter((itemId) => {
    const inv = invById.get(itemId)
    if (!inv) return false
    return !isNonFoodUniformOrJanitorialItem(inv)
  })
  const massBalanceItemIds = eligibleItemIds.filter((itemId) => {
    if (PROTEIN_ID_TO_KEY.has(itemId)) return false
    const inv = invById.get(itemId)
    return Boolean(
      inv &&
        (isHistoricalMassBalanceItem({ id: itemId, name: inv.name }) ||
          FOOD_ONLY_LIQUIDS_ITEM_IDS.has(itemId))
    )
  })
  const massBalanceItemIdSet = new Set<string>(massBalanceItemIds)
  const massBalanceCatalogItems = massBalanceItemIds
    .map((id) => {
      const inv = invById.get(id)
      return inv ? { id, name: String(inv.name || '') } : null
    })
    .filter((x): x is { id: string; name: string } => x !== null)

  // 2. Consultas escalares indexadas y filtradas en PostgreSQL (sin JSONB pesados y excluyendo AUTO_CYCLE_V2 en SQL)
  const salesRows = await fetchAllPaginated<any>((f, t) =>
    supabase
      .from('sales_daily_cache')
      .select('id, store_id, business_date, net_sales, gross_sales, order_count, labor_hours, updated_at')
      .in('store_id', queriedStoreExternalIds)
      .gte('business_date', histLookbackStart)
      .lte('business_date', endDate)
      .order('business_date', { ascending: true })
      .order('id', { ascending: true })
      .range(f, t)
  )

  const fcCacheRows = await fetchAllPaginated<any>((f, t) =>
    supabase
      .from('food_cost_daily_cache')
      .select('id, store_id, business_date, net_sales, food_cost, total_cost, packaging_cost')
      .in('store_id', queriedStoreExternalIds)
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('business_date', { ascending: true })
      .order('id', { ascending: true })
      .range(f, t)
  )

  const recentCounts =
    eligibleItemIds.length > 0
      ? await fetchAllPaginated<any>((f, t) =>
          supabase
            .from('inventory_counts')
            .select('id, store_id, inventory_item_id, count_date, quantity_on_hand, counted_by, notes, created_at')
            .in('inventory_item_id', eligibleItemIds)
            .in('store_id', queriedStoreTextIds)
            .or('counted_by.is.null,counted_by.neq.AUTO_CYCLE_V2')
            .gte('count_date', anchorLookbackStart)
            .lte('count_date', endDate)
            .order('count_date', { ascending: true })
            .order('id', { ascending: true })
            .range(f, t)
        )
      : []

  const histMassCounts =
    massBalanceItemIds.length > 0 && histLookbackStart <= histMassOnlyEnd
      ? await fetchAllPaginated<any>((f, t) =>
          supabase
            .from('inventory_counts')
            .select('id, store_id, inventory_item_id, count_date, quantity_on_hand, counted_by, notes, created_at')
            .in('inventory_item_id', massBalanceItemIds)
            .in('store_id', queriedStoreTextIds)
            .or('counted_by.is.null,counted_by.neq.AUTO_CYCLE_V2')
            .gte('count_date', histLookbackStart)
            .lte('count_date', histMassOnlyEnd)
            .order('count_date', { ascending: true })
            .order('id', { ascending: true })
            .range(f, t)
        )
      : []

  const rawCounts = [...histMassCounts, ...recentCounts]

  const rawOrders = await fetchAllPaginated<any>((f, t) =>
    supabase
      .from('inventory_orders')
      .select('id, store_id, order_date, status, qb_invoice_number')
      .in('store_id', queriedStoreNumericIds)
      .in('order_type', ['daily', 'liquids'])
      .in('status', ['sent', 'received'])
      .gte('order_date', histLookbackStart)
      .lte('order_date', endDate)
      .order('order_date', { ascending: true })
      .order('id', { ascending: true })
      .range(f, t)
  )

  const orderById = new Map<string, any>(rawOrders.map((o: any) => [String(o.id), o]))
  const recentOrderIds: string[] = []
  const histMassOrderIds: string[] = []
  for (const o of rawOrders) {
    const oDate = String(o.order_date || '')
    if (oDate >= anchorLookbackStart) recentOrderIds.push(String(o.id))
    else histMassOrderIds.push(String(o.id))
  }

  const rawOrderLines: any[] = []
  if (eligibleItemIds.length > 0) {
    for (let i = 0; i < recentOrderIds.length; i += 200) {
      const batch = recentOrderIds.slice(i, i + 200)
      const lines = await fetchAllPaginated<any>((f, t) =>
        supabase
          .from('inventory_order_lines')
          .select('id, order_id, inventory_item_id, calculated_qty, adjusted_qty, final_qty, par_value')
          .in('order_id', batch)
          .in('inventory_item_id', eligibleItemIds)
          .order('id', { ascending: true })
          .range(f, t)
      )
      rawOrderLines.push(...lines)
    }
  }
  if (massBalanceItemIds.length > 0) {
    for (let i = 0; i < histMassOrderIds.length; i += 200) {
      const batch = histMassOrderIds.slice(i, i + 200)
      const lines = await fetchAllPaginated<any>((f, t) =>
        supabase
          .from('inventory_order_lines')
          .select('id, order_id, inventory_item_id, calculated_qty, adjusted_qty, final_qty, par_value')
          .in('order_id', batch)
          .in('inventory_item_id', massBalanceItemIds)
          .order('id', { ascending: true })
          .range(f, t)
      )
      rawOrderLines.push(...lines)
    }
  }

  const transfers = await fetchConfirmedStoreTransfers({
    supabase,
    storeIds: queriedStoreNumericIds,
    minDate: histLookbackStart,
    maxDate: endDate,
  })
  const transferNetMap = buildStoreItemDateNetTransferMap(transfers, new Set(queriedStoreNumericIds))

  // Revisión ligera vía helper canónico (solo columnas escalares) de traslados pendientes sin confirmar en el periodo
  let pendingTransfersCount = 0
  try {
    const selectedStoreIdsList = selectedStores.map((s) => s.id)
    if (selectedStoreIdsList.length > 0) {
      const pendingSummary = await fetchPendingStoreTransfersSummary({
        supabase,
        storeIds: selectedStoreIdsList,
        minDate: addDaysIso(startDate, -3),
        maxDate: endDate,
      })
      pendingTransfersCount = pendingSummary.totalCount
    }
  } catch {
    // Tabla opcional o error no bloqueante
  }
  if (pendingTransfersCount > 0) {
    addWarning(
      `Hay ${pendingTransfersCount} traslado(s) entre sucursales pendiente(s) por confirmar en el periodo; pueden provocar variaciones temporales o consumos negativos hasta confirmarse.`
    )
  }
  const toastNameByGuid = new Map<string, string>(
    catalog.menuItems.map((m: any) => [String(m.guid), String(m.name)])
  )
  const guidsByNormalizedMenuName = new Map<string, string[]>()
  for (const m of catalog.menuItems) {
    const k = normalize(m.name)
    const arr = guidsByNormalizedMenuName.get(k) || []
    arr.push(String(m.guid))
    guidsByNormalizedMenuName.set(k, arr)
  }
  const foodRecipesByGuid = new Map<string, any[]>()
  for (const r of catalog.recipes) {
    const rType = String(r.type || 'food').trim().toLowerCase()
    if (rType.startsWith('cogs_')) continue
    const g = String(r.toast_menu_item_guid || '')
    if (!g) continue
    const arr = foodRecipesByGuid.get(g) || []
    arr.push(r)
    foodRecipesByGuid.set(g, arr)
  }
  const meatEvalCtx = { toastNameByGuid, foodRecipesByGuid, guidsByNormalizedMenuName }

  const engineCatalogItems = catalog.invItems.map((i: any) => ({
    id: String(i.id),
    name: String(i.name),
    unit_type: i.unit_type,
    unit_measure: i.unit_measure,
    quantity_per_unit: Number(i.quantity_per_unit || 1),
    yield_percent: i.yield_percent != null && Number(i.yield_percent) > 0 ? Number(i.yield_percent) : null,
  }))

  const engineRecipes = catalog.recipes.map((r: any) => ({
    toast_menu_item_guid: String(r.toast_menu_item_guid || ''),
    inventory_item_id: String(r.inventory_item_id || ''),
    quantity: Number(r.quantity || 0),
    unit: String(r.unit || 'pza'),
    type: String(r.type || 'food'),
  }))

  // 3. Evaluar cada `(storeId, businessDate)` de PMIX una sola vez en memoria:
  //    a) las 8 proteínas con `evaluatePmixItemsForProtein`
  //    b) todos los 51 insumos con `calculateDailyOrderConsumption`
  //    c) conteo de las 10 familias de platillos en `[startDate, endDate]`
  const selectedStoreIdSet = new Set<number>(selectedStores.map((s) => s.id))

  // `${storeId}::${date}` -> itemId -> units (en unidad de Orden Diaria)
  const dailyTheoUnitsByStoreDate = new Map<string, Map<string, number>>()
  // `${storeId}::${date}` -> suma de net_sales de PMIX (respaldo si falta sales_daily_cache o en día abierto)
  const pmixNetSalesByStoreDate = new Map<string, number>()
  // `${storeId}::${date}::${proteinKey}` -> { rawLbs, cookedLbs, tacos, burritos, quesadillas, mulitas, tortas, plates, traysCookedLbs }
  const dailyMeatDetailByStoreDate = new Map<
    string,
    {
      rawLbs: number
      cookedLbs: number
      tacos: number
      burritos: number
      quesadillas: number
      mulitas: number
      tortas: number
      plates: number
      traysCookedLbs: number
    }
  >()

  // Contadores de platillos vendidos por tienda en `[startDate, endDate]`
  const storeDishCounters = new Map<
    number,
    {
      tacos: number
      burritos: number
      quesadillas: number
      mulitas: number
      sopes: number
      tortas: number
      platesNachosTrays: number
    }
  >()
  for (const st of queriedStores) {
    storeDishCounters.set(st.id, {
      tacos: 0,
      burritos: 0,
      quesadillas: 0,
      mulitas: 0,
      sopes: 0,
      tortas: 0,
      platesNachosTrays: 0,
    })
  }

  // Acumulador de las 10 familias de platillos para `selectedStores` en `[startDate, endDate]`
  const FAMILY_ORDER: ExecutiveDishFamilyKey[] = [
    'tacos',
    'burritos',
    'quesadillas',
    'mulitas',
    'sopes',
    'tortas',
    'plates_breakfast_nachos',
    'party_trays_lbs',
    'sides_extras',
    'aguas_drinks_desserts',
  ]
  const familyAcc = new Map<
    ExecutiveDishFamilyKey,
    {
      ordersSold: number
      exactUnitsServed: number
      netSalesUsd: number
      meatCookedLbs: number
      meatRawLbs: number
      itemsMap: Map<string, { ordersSold: number; exactUnitsServed: number; netSalesUsd: number }>
    }
  >()
  for (const fk of FAMILY_ORDER) {
    familyAcc.set(fk, {
      ordersSold: 0,
      exactUnitsServed: 0,
      netSalesUsd: 0,
      meatCookedLbs: 0,
      meatRawLbs: 0,
      itemsMap: new Map(),
    })
  }

  // Acumulador de platillos relacionados por proteína en `selectedStores` `[startDate, endDate]`
  const proteinDishTotals = new Map<
    ActiveProteinKey,
    { tacos: number; burritos: number; tortas: number; quesadillas: number; mulitas: number; plates: number }
  >()
  for (const pk of Object.keys(ACTIVE_PROTEIN_IDS) as ActiveProteinKey[]) {
    proteinDishTotals.set(pk, { tacos: 0, burritos: 0, tortas: 0, quesadillas: 0, mulitas: 0, plates: 0 })
  }

  const processSinglePmixRow = (pRow: { store_id: string; business_date: string; items: any }) => {
    const store = storeByExternalId.get(String(pRow.store_id))
    if (!store) return
    const storeId = store.id
    const bDate = String(pRow.business_date)
    const pmixItems: any[] = Array.isArray(pRow.items) ? pRow.items : []
    const inSelectedWindow = bDate >= startDate && bDate <= endDate
    const isSelectedStore = selectedStoreIdSet.has(storeId)

    // A. Evaluar todos los insumos no cárnicos con `calculateDailyOrderConsumption`
    const byChannel = new Map<string, any[]>()
    const stDish = storeDishCounters.get(storeId)!
    let dayPmixNetSales = 0

    for (const pm of pmixItems) {
      const qty = Number(pm.quantity_sold ?? pm.quantity ?? 0)
      if (!Number.isFinite(qty) || qty <= 0) continue
      const rawName = String(pm.name || '')
      const netSalesItem = Number(pm.net_sales || 0)
      if (Number.isFinite(netSalesItem)) dayPmixNetSales += netSalesItem

      if (inSelectedWindow) {
        const cls = classifyAllMenuDishFamily(rawName, pm.guid)
        if (cls.isFoodOrDrink && cls.subUnitsMultiplier > 0) {
          const unitsServed = qty * cls.subUnitsMultiplier
          if (cls.familyKey === 'tacos') stDish.tacos += unitsServed
          else if (cls.familyKey === 'burritos') stDish.burritos += unitsServed
          else if (cls.familyKey === 'quesadillas') stDish.quesadillas += unitsServed
          else if (cls.familyKey === 'mulitas') stDish.mulitas += unitsServed
          else if (cls.familyKey === 'sopes') stDish.sopes += unitsServed
          else if (cls.familyKey === 'tortas') stDish.tortas += unitsServed
          else if (cls.familyKey === 'plates_breakfast_nachos' || cls.familyKey === 'party_trays_lbs') {
            stDish.platesNachosTrays += unitsServed
          }

          if (isSelectedStore) {
            const fBucket = familyAcc.get(cls.familyKey)!
            fBucket.ordersSold += qty
            fBucket.exactUnitsServed += unitsServed
            fBucket.netSalesUsd += netSalesItem
            const baseClean = extractBaseMenuItemName(rawName) || rawName
            const prevIt = fBucket.itemsMap.get(baseClean) || {
              ordersSold: 0,
              exactUnitsServed: 0,
              netSalesUsd: 0,
            }
            prevIt.ordersSold += qty
            prevIt.exactUnitsServed += unitsServed
            prevIt.netSalesUsd += netSalesItem
            fBucket.itemsMap.set(baseClean, prevIt)
          }
        }
      }

      const pmGuid = String(pm.guid || '').trim()
      if (pmGuid && NON_FOOD_POS_GUIDS.has(pmGuid.toLowerCase())) continue

      const catalogBaseName = pmGuid ? toastNameByGuid.get(pmGuid) : undefined
      let resolvedSelName = catalogBaseName || extractBaseMenuItemName(rawName) || rawName
      // Preservar rango explícito (15-20 / 20-25 / 25-30 / 30-40 People) en Party Trays cuando Toast no lo incluye en el nombre base
      const sizeMatch = rawName.match(/\b(?:15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40)\s*(?:people|personas)\b/i)
      if (sizeMatch && !/\d+\s*-\s*\d+\s*(?:people|personas)/i.test(resolvedSelName)) {
        resolvedSelName = `${resolvedSelName} (${sizeMatch[0]})`
      }
      const baseMenuNorm = normalize(catalogBaseName || '')

      const unitPrice =
        Number(pm.unit_price) > 0
          ? Number(pm.unit_price)
          : qty > 0
            ? Number(pm.gross_sales ?? pm.net_sales ?? 0) / qty
            : 0

      // 1) Extraer todos los grupos parentéticos de rawName (sin romper "(In Store)" ni múltiples paréntesis)
      const parenTokenCounts = new Map<string, { raw: string; count: number }>()
      const cleanForParen = rawName.replace(/\(\s*in\s+store\s*\)/gi, '')
      for (const m of cleanForParen.matchAll(/\(([^)]+)\)/g)) {
        const groupContent = m[1].trim()
        if (!groupContent) continue
        if (baseMenuNorm && baseMenuNorm.includes(normalize(`(${groupContent})`))) continue
        for (const rawTok of groupContent.split(',')) {
          const tok = rawTok.trim()
          const tokNorm = normalize(tok)
          if (!tok || !tokNorm || tokNorm === 'in store' || /^\d+\s*-\s*\d+\s*(?:people|personas)$/.test(tokNorm)) {
            continue
          }
          const prev = parenTokenCounts.get(tokNorm) || { raw: tok, count: 0 }
          prev.count += 1
          parenTokenCounts.set(tokNorm, prev)
        }
      }

      const resolvedNormSet = new Set<string>()
      const hasJackInParens = Array.from(parenTokenCounts.keys()).some((k) => /^jack\s+cheese\b/.test(k))

      // 2) Contar ocurrencias exactas en modifier_guids para resolver sub-tacos de Taco Plate (3 * qty),
      //    preservar GUID oficial en tokens parentéticos (ej. Con Lechuga (In Store) c347ef71...) y exclusiones parciales
      const modGuidCounts = new Map<string, number>()
      if (Array.isArray(pm.modifier_guids)) {
        for (const mg of pm.modifier_guids) {
          const gStr = String(mg || '').trim()
          if (gStr) modGuidCounts.set(gStr, (modGuidCounts.get(gStr) || 0) + 1)
        }
      }

      const isTacoPlateSel =
        pmGuid === 'e5bb7d3e-2a4c-4293-86a8-6b2ccae940ad' ||
        isTacoPlateMenuItem(catalogBaseName || rawName)
      const isSubTacoToken = (txtNorm: string) =>
        /taco\s+(?:asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche|vegetar|veggie|vegie|tripa)/.test(
          txtNorm
        )

      const modGuidTacoEntries: Array<{ guid: string; name: string; norm: string; count: number }> = []
      const modGuidCandidatesByNorm = new Map<string, Array<{ guid: string; name: string; count: number }>>()
      for (const [mg, rawCnt] of modGuidCounts.entries()) {
        const rawModName = toastNameByGuid.get(mg)
        if (!rawModName) continue
        const cleanModName = rawModName.replace(/\s*\(\s*in\s+store\s*\)\s*$/i, '').trim()
        const normMod = normalize(cleanModName)
        if (!normMod) continue
        const arr = modGuidCandidatesByNorm.get(normMod) || []
        arr.push({ guid: mg, name: rawModName, count: rawCnt })
        modGuidCandidatesByNorm.set(normMod, arr)
        if (isTacoPlateSel && (SUB_TACO_MOD_GUIDS_TVF.has(mg) || isSubTacoToken(normMod))) {
          modGuidTacoEntries.push({ guid: mg, name: cleanModName, norm: normMod, count: rawCnt })
        }
      }

      const basePerOrderMods: Array<{ guid?: string; raw: string; perUnitQty: number }> = []
      const modGuidTacoSum = modGuidTacoEntries.reduce((sum, e) => sum + e.count, 0)
      const useModGuidsForTacoPlate = isTacoPlateSel && modGuidTacoEntries.length > 0 && modGuidTacoSum > 0
      if (useModGuidsForTacoPlate) {
        for (const entry of modGuidTacoEntries) {
          basePerOrderMods.push({
            guid: entry.guid,
            raw: entry.name,
            perUnitQty: (entry.count / modGuidTacoSum) * 3,
          })
          resolvedNormSet.add(entry.norm)
        }
      }

      const parenTacoEntries: Array<[string, { raw: string; count: number }]> = []
      for (const [tokNorm, { raw, count }] of parenTokenCounts.entries()) {
        if (isTacoPlateSel && isSubTacoToken(tokNorm)) {
          if (!useModGuidsForTacoPlate) parenTacoEntries.push([tokNorm, { raw, count }])
          continue
        }
        const guidMatches = modGuidCandidatesByNorm.get(tokNorm)
        if (guidMatches && guidMatches.length === 1) {
          basePerOrderMods.push({
            guid: guidMatches[0].guid,
            raw: guidMatches[0].name,
            perUnitQty: qty > 0 ? guidMatches[0].count / qty : count,
          })
        } else {
          basePerOrderMods.push({ raw, perUnitQty: count })
        }
        resolvedNormSet.add(tokNorm)
      }

      if (isTacoPlateSel && !useModGuidsForTacoPlate && parenTacoEntries.length > 0) {
        const parenTacoSum = parenTacoEntries.reduce((sum, [, info]) => sum + info.count, 0)
        for (const [tokNorm, { raw, count }] of parenTacoEntries) {
          basePerOrderMods.push({
            raw,
            perUnitQty: parenTacoSum > 0 ? (count / parenTacoSum) * 3 : count,
          })
          resolvedNormSet.add(tokNorm)
        }
      }

      const partialGuidMods: Array<{ guid: string; name: string; effCount: number }> = []
      for (const [mg, rawCnt] of modGuidCounts.entries()) {
        const rawModName = toastNameByGuid.get(mg)
        if (!rawModName) continue
        const cleanModName = rawModName.replace(/\s*\(\s*in\s+store\s*\)\s*$/i, '').trim()
        const normMod = normalize(cleanModName)
        if (!normMod || resolvedNormSet.has(normMod) || resolvedNormSet.has(normalize(rawModName))) continue

        const isRemovalMod = /^(?:no|sin)\s+/.test(normMod) || /^(?:solo\s+(?:frijol(?:es)?|arroz)|meat\s*only)\b/.test(normMod)
        const isOfficialConLechuga = mg === CON_LECHUGA_IN_STORE_MOD_GUID || /^con\s+lechuga\b/.test(normMod)
        // Si no había paréntesis en pm.name, permitir también modificadores funcionales; de lo contrario, exclusiones "No/Sin" o Con Lechuga oficial
        if (!isRemovalMod && !isOfficialConLechuga && parenTokenCounts.size > 0) continue
        if (hasJackInParens && /^(?:no|sin)\s+(?:jack|cheese|queso)\b/.test(normMod) && rawCnt < qty) continue

        const effCount = Math.min(qty, Math.max(0, Math.round(rawCnt)))
        if (effCount <= 0) continue
        resolvedNormSet.add(normMod)
        partialGuidMods.push({ guid: mg, name: isOfficialConLechuga ? rawModName : cleanModName, effCount })
      }

      const ch = String(pm.group_name || 'In Store')
      const list = byChannel.get(ch) || []

      // Particionar [0, qty) en intervalos exactos para que cada modificador parcial tenga mod.quantity === sliceQty
      // y descuente exactamente effCount porciones (nunca effCount * qty ni 0 por exclusión parcial).
      if (partialGuidMods.length === 0) {
        list.push({
          guid: pmGuid,
          name: resolvedSelName,
          price: unitPrice,
          quantity: qty,
          modifiers: basePerOrderMods.map((bm) => ({
            ...(bm.guid ? { guid: bm.guid } : {}),
            name: bm.raw,
            quantity: bm.perUnitQty * qty,
          })),
        })
      } else {
        const breakpoints = Array.from(
          new Set<number>([0, qty, ...partialGuidMods.map((m) => m.effCount).filter((c) => c > 0 && c < qty)])
        ).sort((a, b) => a - b)

        for (let bi = 0; bi < breakpoints.length - 1; bi++) {
          const sliceStart = breakpoints[bi]
          const sliceEnd = breakpoints[bi + 1]
          const sliceQty = sliceEnd - sliceStart
          if (sliceQty <= 0) continue
          const sliceMods: Array<{ guid?: string | null; name: string; quantity: number }> = basePerOrderMods.map(
            (bm) => ({
              ...(bm.guid ? { guid: bm.guid } : {}),
              name: bm.raw,
              quantity: bm.perUnitQty * sliceQty,
            })
          )
          for (const pmMod of partialGuidMods) {
            if (pmMod.effCount >= sliceEnd) {
              sliceMods.push({
                guid: pmMod.guid,
                name: pmMod.name,
                quantity: sliceQty,
              })
            }
          }
          list.push({
            guid: pmGuid,
            name: resolvedSelName,
            price: unitPrice,
            quantity: sliceQty,
            modifiers: sliceMods,
          })
        }
      }
      byChannel.set(ch, list)
    }

    const tickets = Array.from(byChannel.entries()).map(([ch, sels], idx) => ({
      orderGuid: `pmix-${storeId}-${bDate}-${idx}`,
      businessDate: bDate,
      diningOptionName: ch,
      deliveryService: /uber|doordash|grubhub|postmates/i.test(ch) ? ch : undefined,
      selections: sels,
    }))

    const engineRes = calculateDailyOrderConsumption(
      storeId,
      bDate,
      tickets as any,
      engineRecipes as any,
      engineCatalogItems as any
    )
    const dayMap = new Map<string, number>()
    for (const [itemId, det] of engineRes.itemConsumption.entries()) {
      dayMap.set(itemId, Number(det.totalCalculatedUsage || 0))
    }

    pmixNetSalesByStoreDate.set(`${storeId}::${bDate}`, dayPmixNetSales)

    // Filtrar marcadores no alimentarios antes de evaluar proteínas para paridad exacta con dishFamilies
    const foodOnlyPmixItems = pmixItems.filter((pm) => {
      const g = String(pm?.guid || '').trim().toLowerCase()
      return !g || !NON_FOOD_POS_GUIDS.has(g)
    })

    // B. Evaluar las 8 proteínas con `evaluatePmixItemsForProtein` (sobrescribe en `dayMap` con precisión exacta de bolsas)
    for (const [pKey, itemId] of Object.entries(ACTIVE_PROTEIN_IDS) as Array<[ActiveProteinKey, string]>) {
      const invMeat = invById.get(itemId)
      const yieldPct = Number(invMeat?.yield_percent || MEAT_COOKING_YIELDS[pKey] * 100 || 100)
      const bagLbs = getHistoricalMeatBagLbs(pKey, bDate, MEAT_DEFAULT_BAG_LBS[pKey])
      const breakdownMap = inSelectedWindow && isSelectedStore ? new Map<string, any>() : undefined
      const mUsage = evaluatePmixItemsForProtein({
        pmixItems: foodOnlyPmixItems as any,
        inventoryItemId: itemId,
        proteinKey: pKey,
        yieldPercent: yieldPct,
        costPerRawLbStore: 1,
        costPerRawLbBodega: 1,
        ctx: meatEvalCtx,
        collectBreakdownMap: breakdownMap,
      })
      const bagsTheo = bagLbs > 0 ? mUsage.rawLbs / bagLbs : 0
      dayMap.set(itemId, bagsTheo)
      dailyMeatDetailByStoreDate.set(`${storeId}::${bDate}::${pKey}`, {
        rawLbs: mUsage.rawLbs,
        cookedLbs: mUsage.cookedLbs,
        tacos: mUsage.tacosUnits,
        burritos: mUsage.burritosUnits,
        quesadillas: mUsage.quesadillasUnits,
        mulitas: mUsage.mulitasUnits,
        tortas: mUsage.tortasUnits,
        plates: mUsage.platesUnits,
        traysCookedLbs: mUsage.partyTraysCookedLbs,
      })

      if (inSelectedWindow && isSelectedStore) {
        const pd = proteinDishTotals.get(pKey)!
        pd.tacos += mUsage.tacosUnits
        pd.burritos += mUsage.burritosUnits
        pd.tortas += mUsage.tortasUnits
        pd.quesadillas += mUsage.quesadillasUnits
        pd.mulitas += mUsage.mulitasUnits
        pd.plates += mUsage.platesUnits

        if (breakdownMap) {
          for (const line of breakdownMap.values()) {
            const dishCls = classifyAllMenuDishFamily(String(line.itemName || ''), line.guid)
            if (!dishCls.isFoodOrDrink || dishCls.subUnitsMultiplier <= 0) continue
            const fb = familyAcc.get(dishCls.familyKey)!
            fb.meatCookedLbs += line.cookedLbs
            fb.meatRawLbs += line.rawLbs
          }
        }
      }
    }

    dailyTheoUnitsByStoreDate.set(`${storeId}::${bDate}`, dayMap)
  }

  // Leer pmix_daily_cache en modo streaming estricto (<= 15 filas por petición HTTP = ~3.2 MB JSONB, cero OFFSET, cero acumulación en RAM),
  // validando isPmixCacheRowFinalized en fechas cerradas (< todayLA), reteniendo filas sin cierre final solo como respaldo
  // y priorizando fechas dentro de [startDate..endDate] para fallback en vivo acotado (<= 15 llamadas, skipCache: false).
  const effectivePmixEnd = endDate <= todayLA ? endDate : todayLA
  const closedPmixEnd = effectivePmixEnd < todayLA ? effectivePmixEnd : addDaysIso(todayLA, -1)
  const finalizedPmixStoreDates = new Set<string>()
  const coveredPmixStoreDates = new Set<string>()
  const missingPmixStoreDates = new Set<string>()
  const verifiedClosedHolidayStDateKeys = new Set<string>()
  const stalePmixStoreDates = new Set<string>()
  const unfinalizedCachedPmixByKey = new Map<string, { store_id: string; business_date: string; items: any }>()

  // Reconocer días festivos oficiales cerrados (ej. Navidad 12/25, Viernes Santo) con cierre finalizado en 0 real
  // antes de consultar fallback live a Toast, evitando quemar las 15 llamadas y falsos "Sin Conteo" en /varianza.
  for (const s of salesRows) {
    const guid = String(s.store_id || '')
    const bDate = String(s.business_date || '')
    if (!guid || !bDate || bDate >= todayLA) continue
    if (!getOfficialStoreHolidaySchedule(bDate)?.is_closed) continue
    if (
      s.net_sales != null &&
      s.order_count != null &&
      Number(s.net_sales) === 0 &&
      Number(s.order_count) === 0 &&
      Number(s.gross_sales ?? 0) === 0 &&
      Number(s.labor_hours ?? 0) === 0 &&
      Boolean(s.updated_at) &&
      isPmixCacheRowFinalized(bDate, s.updated_at, todayLA)
    ) {
      finalizedPmixStoreDates.add(`${guid}::${bDate}`)
      const stObj = storeByExternalId.get(guid)
      if (stObj) {
        const stDateKey = `${stObj.id}::${bDate}`
        coveredPmixStoreDates.add(stDateKey)
        verifiedClosedHolidayStDateKeys.add(stDateKey)
      }
    }
  }

  if (queriedStoreExternalIds.length > 0 && pmixLookbackStart <= closedPmixEnd) {
    await readPmixDailyCacheChunked(supabase, {
      storeGuids: queriedStoreExternalIds,
      startDate: pmixLookbackStart,
      endDate: closedPmixEnd,
      includeUpdatedAt: true,
      chunkRows: PMIX_SAFE_CHUNK_ROWS,
      maxRows: 900,
      onChunk: (chunk) => {
        for (const pRow of chunk) {
          const guid = String(pRow.store_id || '')
          const bDate = String(pRow.business_date || '')
          if (!guid || !bDate || bDate >= todayLA) continue
          if (!Array.isArray(pRow.items) || pRow.items.length === 0) continue
          const stObj = storeByExternalId.get(guid)
          if (!isPmixCacheRowFinalized(bDate, pRow.updated_at, todayLA)) {
            unfinalizedCachedPmixByKey.set(`${guid}::${bDate}`, {
              store_id: guid,
              business_date: bDate,
              items: pRow.items,
            })
            continue
          }
          finalizedPmixStoreDates.add(`${guid}::${bDate}`)
          if (stObj) coveredPmixStoreDates.add(`${stObj.id}::${bDate}`)
          processSinglePmixRow(pRow)
        }
      },
    })
  }

  const MAX_LIVE_PMIX_FALLBACK_CALLS = 15
  let liveFallbackCount = 0
  if (queriedStores.length > 0 && pmixLookbackStart <= effectivePmixEnd) {
    // Priorizar fechas dentro de la ventana solicitada [startDate..effectivePmixEnd] antes que días de lookback [pmixLookbackStart..startDate-1]
    const fallbackQueue: Array<{ st: (typeof queriedStores)[number]; d: string }> = []
    for (let d = startDate; d <= effectivePmixEnd; d = addDaysIso(d, 1)) {
      for (const st of queriedStores) {
        if (!finalizedPmixStoreDates.has(`${st.external_id}::${d}`)) {
          fallbackQueue.push({ st, d })
        }
      }
    }
    for (let d = pmixLookbackStart; d < startDate && d <= effectivePmixEnd; d = addDaysIso(d, 1)) {
      for (const st of queriedStores) {
        if (!finalizedPmixStoreDates.has(`${st.external_id}::${d}`)) {
          fallbackQueue.push({ st, d })
        }
      }
    }

    for (const { st, d } of fallbackQueue) {
      const extKey = `${st.external_id}::${d}`
      const stDateKey = `${st.id}::${d}`
      let resolvedLive = false

      if (diffCalendarDays(d, todayLA) <= 120 && liveFallbackCount < MAX_LIVE_PMIX_FALLBACK_CALLS) {
        liveFallbackCount++
        try {
          const liveItems = await getProductMix({
            storeId: st.external_id,
            startDate: d,
            endDate: d,
            bundleModifiers: true,
            skipCache: false,
          })
          if (Array.isArray(liveItems) && liveItems.length > 0) {
            coveredPmixStoreDates.add(stDateKey)
            processSinglePmixRow({ store_id: st.external_id, business_date: d, items: liveItems })
            resolvedLive = true
          }
        } catch (liveErr) {
          console.warn(`[ExecutiveTVF] Live PMIX fallback omitido en ${st.name} (${d}):`, liveErr)
        }
      }

      if (!resolvedLive) {
        const staleRow = unfinalizedCachedPmixByKey.get(extKey)
        if (staleRow) {
          stalePmixStoreDates.add(stDateKey)
          coveredPmixStoreDates.add(stDateKey)
          processSinglePmixRow(staleRow)
        } else {
          missingPmixStoreDates.add(stDateKey)
        }
      }
    }
  }
  if (stalePmixStoreDates.size > 0) {
    addWarning(
      `Se utilizó caché PMIX previa al cierre final 6:00 AM en ${stalePmixStoreDates.size} tienda-día(s) por falta de refresco en vivo.`
    )
  }

  // 4. Indexar Ventas Netas (con respaldo PMIX vía resolveFoodCostNetSales), Conteos Físicos Humanos y Entregas de Bodega (QBO)
  // `${storeId}::${date}` -> { netSales, orderCount }
  const salesByStoreDate = new Map<string, { netSales: number; orderCount: number }>()
  for (const s of salesRows) {
    const st = storeByExternalId.get(String(s.store_id))
    if (!st) continue
    const bDate = String(s.business_date)
    const key = `${st.id}::${bDate}`
    const pmixNet = pmixNetSalesByStoreDate.get(key) || 0
    const resolved = resolveFoodCostNetSales({
      startDate: bDate,
      endDate: bDate,
      pmixNetSales: pmixNet,
      cachedDailySales: Number(s.net_sales || 0),
      todayBusinessDateLA: todayLA,
    })
    salesByStoreDate.set(key, {
      netSales: resolved.netSales,
      orderCount: Number(s.order_count || 0),
    })
  }
  // Rellenar cualquier tienda-día presente en PMIX pero ausente en sales_daily_cache
  for (const [stDateKey, pmixNet] of pmixNetSalesByStoreDate.entries()) {
    if (pmixNet <= 0) continue
    const existing = salesByStoreDate.get(stDateKey)
    if (!existing || existing.netSales <= 0) {
      salesByStoreDate.set(stDateKey, {
        netSales: round2(pmixNet),
        orderCount: existing?.orderCount || 0,
      })
    }
  }

  const fcCacheByStoreId = new Map<number, { sales: number; foodCost: number; packagingCost: number }>()
  for (const fc of fcCacheRows) {
    const st = storeByExternalId.get(String(fc.store_id))
    if (!st) continue
    const fcNetSales = Number(fc.net_sales || 0)
    const resolvedFcUsd = resolveCachedFoodCostDollars({
      food_cost: fc.food_cost,
      total_cost: fc.total_cost,
      packaging_cost: fc.packaging_cost,
    })
    if (isInvalidFoodCostCacheRow(resolvedFcUsd, fcNetSales)) continue
    const prev = fcCacheByStoreId.get(st.id) || { sales: 0, foodCost: 0, packagingCost: 0 }
    prev.sales += fcNetSales
    prev.foodCost += resolvedFcUsd
    prev.packagingCost += Number(fc.packaging_cost || 0)
    fcCacheByStoreId.set(st.id, prev)
  }

  // `${storeId}::${itemId}` -> Map<date, { qty, by, createdAt }>
  const humanCountsByStoreItem = new Map<string, Map<string, { qty: number; by: string | null; createdAt: string }>>()
  const numericStoreSet = new Set(queriedStoreNumericIds.map(String))
  for (const c of rawCounts) {
    // Guardia estricta: NUNCA coercionar null/undefined/"" a 0 (evita falsos consumos del 100% o consumos negativos)
    if (
      c.quantity_on_hand === null ||
      c.quantity_on_hand === undefined ||
      String(c.quantity_on_hand).trim() === ''
    ) {
      continue
    }
    const parsedQty = Number(c.quantity_on_hand)
    if (!Number.isFinite(parsedQty) || parsedQty < 0) continue
    if (!isHumanPhysicalCountRow(c) || isAutoCycleCountRecord({ countedBy: c.counted_by, notes: c.notes })) {
      continue
    }
    const rawSt = String(c.store_id || '').trim()
    let stNum: number | null = null
    if (numericStoreSet.has(rawSt)) stNum = Number(rawSt)
    else {
      const byExt = storeByExternalId.get(rawSt)
      if (byExt) stNum = byExt.id
    }
    if (!stNum) continue
    const itemId = String(c.inventory_item_id)
    const cDate = String(c.count_date)
    const key = `${stNum}::${itemId}`
    let dMap = humanCountsByStoreItem.get(key)
    if (!dMap) {
      dMap = new Map()
      humanCountsByStoreItem.set(key, dMap)
    }
    const prev = dMap.get(cDate)
    const createdAt = String(c.created_at || '')
    if (!prev || createdAt >= prev.createdAt) {
      dMap.set(cDate, {
        qty: parsedQty,
        by: c.counted_by ? String(c.counted_by) : null,
        createdAt,
      })
    }
  }

  // `${storeId}::${itemId}::${orderDate}` -> { qty, invoices, parValue, calculatedQty }
  const arrivalsByStoreItemDate = new Map<
    string,
    { qty: number; invoices: string[]; parValue: number; calculatedQty: number }
  >()
  for (const l of rawOrderLines) {
    const ord = orderById.get(String(l.order_id))
    if (!ord) continue
    const stNum = Number(ord.store_id)
    const itemId = String(l.inventory_item_id)
    const oDate = String(ord.order_date)
    const rawQty = l.final_qty ?? l.adjusted_qty ?? l.calculated_qty ?? 0
    const qty = Number(rawQty)
    if (!Number.isFinite(qty) || qty < 0) continue
    const parVal = Number(l.par_value ?? 0)
    const calcVal = Number(l.calculated_qty ?? 0)
    const key = `${stNum}::${itemId}::${oDate}`
    const cur = arrivalsByStoreItemDate.get(key) || { qty: 0, invoices: [], parValue: 0, calculatedQty: 0 }
    cur.qty += qty
    if (Number.isFinite(parVal) && parVal > cur.parValue) cur.parValue = parVal
    if (Number.isFinite(calcVal) && calcVal > 0) cur.calculatedQty += calcVal
    if (ord.qb_invoice_number) {
      const tag = `#${ord.qb_invoice_number}`
      if (!cur.invoices.includes(tag)) cur.invoices.push(tag)
    }
    arrivalsByStoreItemDate.set(key, cur)
  }

  // Pre-construir series históricas causales por tienda para calculateCausalMassBalanceFromSeries
  // (ventana estacional de 14d para Champurrado/Aguas, 28d/42d para salsabar, split Lun-Vie vs Sáb+Dom y filtro de picos)
  const massBalanceSeriesByStore = new Map<
    number,
    {
      counts: HistoricalCountPoint[]
      arrivals: HistoricalOrderArrivalPoint[]
      sales: HistoricalDailySalesPoint[]
      netTransfers: Array<{ inventoryItemId: string; transferDate: string; netQty: number }>
    }
  >()
  for (const st of queriedStores) {
    massBalanceSeriesByStore.set(st.id, { counts: [], arrivals: [], sales: [], netTransfers: [] })
  }
  for (const [k, dMap] of humanCountsByStoreItem.entries()) {
    const [stStr, iid] = k.split('::')
    if (!massBalanceItemIdSet.has(iid)) continue
    const series = massBalanceSeriesByStore.get(Number(stStr))
    if (!series) continue
    for (const [cDate, rec] of dMap.entries()) {
      series.counts.push({
        inventoryItemId: iid,
        countDate: cDate,
        quantityOnHand: rec.qty,
        countedBy: rec.by,
      })
    }
  }
  for (const [k, rec] of arrivalsByStoreItemDate.entries()) {
    const [stStr, iid, oDate] = k.split('::')
    if (!massBalanceItemIdSet.has(iid)) continue
    const series = massBalanceSeriesByStore.get(Number(stStr))
    if (!series) continue
    series.arrivals.push({
      inventoryItemId: iid,
      orderDate: oDate,
      deliveredQty: rec.qty,
      parValue: rec.parValue,
      calculatedQty: rec.calculatedQty,
    })
  }
  for (const [k, rec] of salesByStoreDate.entries()) {
    const [stStr, bDate] = k.split('::')
    const series = massBalanceSeriesByStore.get(Number(stStr))
    if (!series) continue
    series.sales.push({
      businessDate: bDate,
      netSales: rec.netSales,
      orderCount: rec.orderCount,
    })
  }
  for (const [k, rec] of transferNetMap.entries()) {
    const [stStr, iid, tDate] = k.split('::')
    if (!massBalanceItemIdSet.has(iid)) continue
    const series = massBalanceSeriesByStore.get(Number(stStr))
    if (!series) continue
    series.netTransfers.push({
      inventoryItemId: iid,
      transferDate: tDate,
      netQty: rec.netQty,
    })
  }

  const causalMassBalanceMemo = new Map<string, ReturnType<typeof calculateCausalMassBalanceFromSeries>>()
  const getCausalMassBalanceForStoreDate = (storeId: number, targetBusinessDate: string) => {
    const memoKey = `${storeId}::${targetBusinessDate}`
    const cached = causalMassBalanceMemo.get(memoKey)
    if (cached) return cached
    const series = massBalanceSeriesByStore.get(storeId)
    const computed = calculateCausalMassBalanceFromSeries({
      businessDate: targetBusinessDate,
      items: massBalanceCatalogItems,
      counts: series?.counts || [],
      arrivals: series?.arrivals || [],
      sales: series?.sales || [],
      netTransfers: series?.netTransfers || [],
    })
    causalMassBalanceMemo.set(memoKey, computed)
    return computed
  }

  // Tasa limpia por suma de tramos válidos (sin picos, sin negativos, con cobertura total de ventas)
  // usada ÚNICAMENTE cuando calculateCausalMassBalanceFromSeries tuvo >= 3 muestras pero la mediana diaria dio 0
  // (artículos de baja rotación por caja entera como Viva Lard 48 lb, Agua Gavilan, Cafés).
  const computeCleanLowVelocityPreRate = (
    storeId: number,
    itemId: string,
    t0: string,
    sortedDates: string[],
    countMap: Map<string, { qty: number; by: string | null; createdAt: string }>
  ): number => {
    const preDates = sortedDates.filter((d) => d <= t0)
    if (preDates.length < 2) return 0
    // Detectar días con salto anómalo (typo de conteo hacia arriba o hacia abajo)
    const spikedDates = new Set<string>()
    for (let k = 1; k < preDates.length; k++) {
      const d0 = preDates[k - 1]
      const d1 = preDates[k]
      const span = diffCalendarDays(d0, d1)
      if (span < 1 || span > 3) continue
      let arr = 0
      for (let d = d0; d < d1; d = addDaysIso(d, 1)) {
        arr += arrivalsByStoreItemDate.get(`${storeId}::${itemId}::${d}`)?.qty || 0
      }
      for (let d = addDaysIso(d0, 1); d <= d1; d = addDaysIso(d, 1)) {
        arr += transferNetMap.get(`${storeId}::${itemId}::${d}`)?.netQty || 0
      }
      if (countMap.get(d0)!.qty + arr - countMap.get(d1)!.qty < -2) {
        spikedDates.add(d0)
        spikedDates.add(d1)
      }
    }
    let cleanUsedSum = 0
    let cleanSalesSum = 0
    let validSpanDays = 0
    for (let k = 1; k < preDates.length; k++) {
      const p0 = preDates[k - 1]
      const p1 = preDates[k]
      if (spikedDates.has(p0) || spikedDates.has(p1)) continue
      const span = diffCalendarDays(p0, p1)
      if (span < 1 || span > 10) continue
      let pArr = 0
      for (let d = p0; d < p1; d = addDaysIso(d, 1)) {
        pArr += arrivalsByStoreItemDate.get(`${storeId}::${itemId}::${d}`)?.qty || 0
      }
      for (let d = addDaysIso(p0, 1); d <= p1; d = addDaysIso(d, 1)) {
        pArr += transferNetMap.get(`${storeId}::${itemId}::${d}`)?.netQty || 0
      }
      const pUsed = countMap.get(p0)!.qty + pArr - countMap.get(p1)!.qty
      if (!Number.isFinite(pUsed) || pUsed < 0) continue
      let pSales = 0
      let missingDaySales = false
      for (let d = addDaysIso(p0, 1); d <= p1; d = addDaysIso(d, 1)) {
        const dSales = salesByStoreDate.get(`${storeId}::${d}`)?.netSales || 0
        if (dSales <= 200) {
          missingDaySales = true
          break
        }
        pSales += dSales
      }
      if (missingDaySales || pSales <= 500) continue
      cleanUsedSum += pUsed
      cleanSalesSum += pSales
      validSpanDays += span
    }
    if (validSpanDays >= 5 && cleanUsedSum > 0 && cleanSalesSum > 3000) {
      return cleanUsedSum / (cleanSalesSum / 1000)
    }
    return 0
  }

  // 5. Resolver ancla telescópica canónica `[t0, t1]` para cualquier `(storeId, itemId)` en `[startDate, endDate]`
  const resolveAnchor = (sortedDates: string[]) =>
    resolveCanonicalTelescopingAnchor(sortedDates, startDate, endDate)

  const endWindowInstantMs = buildLAInstant(addDaysIso(endDate, 1), 5, 59).getTime()
  // Tramo modal por sucursal considerando TODOS los insumos medidos (desempatando por cercanía a windowDays y prioridad de carnes)
  const storeAllSpanCounts = new Map<
    number,
    Map<string, { t0: string; t1: string; spanDays: number; count: number; meatCount: number }>
  >()
  const storeMissingPmixDaysSet = new Map<number, Set<string>>()

  // 6. Acumuladores por tienda para `storeRows`
  const storeMetricsMap = new Map<
    number,
    {
      netSalesUsd: number
      orderCount: number
      meatsMeasuredCount: number
      meatsTheoBags: number
      meatsPhysicalBags: number
      meatsTheoRawLbs: number
      meatsPhysicalRawLbs: number
      meatsTheoCostStoreUsd: number
      meatsTheoCostBodegaUsd: number
      meatsPhysicalCostStoreUsd: number
      meatsPhysicalCostBodegaUsd: number
      meatsDiffCostStoreUsd: number
      meatsDiffCostBodegaUsd: number
      meatsEquivTacosDiff: number
      asadaRealOzPerTaco: number | null
      allMeasuredItemsCount: number
      negativeItemsCount: number
      allTheoCostStoreUsd: number
      allTheoCostBodegaUsd: number
      allPhysicalCostStoreUsd: number
      allPhysicalCostBodegaUsd: number
      allDiffCostStoreUsd: number
      allDiffCostBodegaUsd: number
      // Porcentajes exactos emparejados por tramo de cada insumo: Σ (itemCost_i / itemSpanSales_i) * 100
      theoPctSumStore: number
      physPctSumStore: number
      theoPctSumBodega: number
      physPctSumBodega: number
      posRecipeTheoPctSumStore: number
      salsabarTheoPctSumStore: number
      posRecipeTheoPctSumBodega: number
      salsabarTheoPctSumBodega: number
      excludedUnmeasuredTheoUsd: number
      excludedNegativeTheoUsd: number
    }
  >()

  for (const st of queriedStores) {
    let sSales = 0
    let sOrders = 0
    for (let d = startDate; d <= endDate; d = addDaysIso(d, 1)) {
      const rec = salesByStoreDate.get(`${st.id}::${d}`)
      if (rec) {
        sSales += rec.netSales
        sOrders += rec.orderCount
      }
    }
    storeMetricsMap.set(st.id, {
      netSalesUsd: round2(sSales),
      orderCount: sOrders,
      meatsMeasuredCount: 0,
      meatsTheoBags: 0,
      meatsPhysicalBags: 0,
      meatsTheoRawLbs: 0,
      meatsPhysicalRawLbs: 0,
      meatsTheoCostStoreUsd: 0,
      meatsTheoCostBodegaUsd: 0,
      meatsPhysicalCostStoreUsd: 0,
      meatsPhysicalCostBodegaUsd: 0,
      meatsDiffCostStoreUsd: 0,
      meatsDiffCostBodegaUsd: 0,
      meatsEquivTacosDiff: 0,
      asadaRealOzPerTaco: null,
      allMeasuredItemsCount: 0,
      negativeItemsCount: 0,
      allTheoCostStoreUsd: 0,
      allTheoCostBodegaUsd: 0,
      allPhysicalCostStoreUsd: 0,
      allPhysicalCostBodegaUsd: 0,
      allDiffCostStoreUsd: 0,
      allDiffCostBodegaUsd: 0,
      theoPctSumStore: 0,
      physPctSumStore: 0,
      theoPctSumBodega: 0,
      physPctSumBodega: 0,
      posRecipeTheoPctSumStore: 0,
      salsabarTheoPctSumStore: 0,
      posRecipeTheoPctSumBodega: 0,
      salsabarTheoPctSumBodega: 0,
      excludedUnmeasuredTheoUsd: 0,
      excludedNegativeTheoUsd: 0,
    })
    storeMissingPmixDaysSet.set(st.id, new Set<string>())
  }

  // Totales globales de platillos en `selectedStores`
  const getSelDishSum = (fn: (c: NonNullable<ReturnType<typeof storeDishCounters.get>>) => number) =>
    round1(selectedStores.reduce((a, s) => a + fn(storeDishCounters.get(s.id)!), 0))

  const selTacosAll = getSelDishSum((c) => c.tacos)
  const selBurritosAll = getSelDishSum((c) => c.burritos)
  const selQuesadillasAll = getSelDishSum((c) => c.quesadillas)
  const selMulitasAll = getSelDishSum((c) => c.mulitas)
  const selSopesAll = getSelDishSum((c) => c.sopes)
  const selTortasAll = getSelDishSum((c) => c.tortas)
  const selPlatesTraysAll = getSelDishSum((c) => c.platesNachosTrays)

  const buildRelatedDishesLabel = (inv: any, proteinKey: ActiveProteinKey | null) => {
    if (proteinKey) {
      const pd = proteinDishTotals.get(proteinKey)!
      const partsEs: string[] = []
      const partsEn: string[] = []
      if (pd.tacos > 0) {
        partsEs.push(`${Math.round(pd.tacos).toLocaleString('en-US')} tacos`)
        partsEn.push(`${Math.round(pd.tacos).toLocaleString('en-US')} tacos`)
      }
      if (pd.burritos > 0) {
        partsEs.push(`${Math.round(pd.burritos).toLocaleString('en-US')} burritos`)
        partsEn.push(`${Math.round(pd.burritos).toLocaleString('en-US')} burritos`)
      }
      if (pd.tortas > 0) {
        partsEs.push(`${Math.round(pd.tortas).toLocaleString('en-US')} tortas`)
        partsEn.push(`${Math.round(pd.tortas).toLocaleString('en-US')} tortas`)
      }
      if (pd.quesadillas + pd.mulitas > 0) {
        const qm = Math.round(pd.quesadillas + pd.mulitas)
        partsEs.push(`${qm.toLocaleString('en-US')} quesad./mulitas`)
        partsEn.push(`${qm.toLocaleString('en-US')} quesad./mulitas`)
      }
      if (pd.plates > 0) {
        partsEs.push(`${Math.round(pd.plates).toLocaleString('en-US')} platos/nachos`)
        partsEn.push(`${Math.round(pd.plates).toLocaleString('en-US')} plates/nachos`)
      }
      return {
        es: partsEs.join(' · ') || 'Sin ventas registradas en periodo',
        en: partsEn.join(' · ') || 'No sales recorded in period',
      }
    }
    const n = normalize(inv.name)
    if (/tortilla.*60ct/.test(n)) {
      return {
        es: `${Math.round(selTacosAll).toLocaleString('en-US')} tacos · platos/desayunos c/ maíz · charolas`,
        en: `${Math.round(selTacosAll).toLocaleString('en-US')} tacos · corn plates/breakfasts · trays`,
      }
    }
    if (/13.*flour/.test(n)) {
      return {
        es: `${Math.round(selBurritosAll).toLocaleString('en-US')} burritos vendidos`,
        en: `${Math.round(selBurritosAll).toLocaleString('en-US')} burritos sold`,
      }
    }
    if (/mulitas/.test(n)) {
      return {
        es: `${Math.round(selMulitasAll).toLocaleString('en-US')} mulitas vendidas`,
        en: `${Math.round(selMulitasAll).toLocaleString('en-US')} mulitas sold`,
      }
    }
    if (/quesadilla\s*bodega/.test(n)) {
      return {
        es: `${Math.round(selQuesadillasAll).toLocaleString('en-US')} quesadillas vendidas`,
        en: `${Math.round(selQuesadillasAll).toLocaleString('en-US')} quesadillas sold`,
      }
    }
    if (/sopes/.test(n)) {
      return {
        es: `${Math.round(selSopesAll).toLocaleString('en-US')} sopes vendidos`,
        en: `${Math.round(selSopesAll).toLocaleString('en-US')} sopes sold`,
      }
    }
    if (/teleras/.test(n)) {
      return {
        es: `${Math.round(selTortasAll).toLocaleString('en-US')} tortas vendidas`,
        en: `${Math.round(selTortasAll).toLocaleString('en-US')} tortas sold`,
      }
    }
    if (/arroz|frijol\s*molido/.test(n)) {
      return {
        es: `${Math.round(selBurritosAll).toLocaleString('en-US')} burritos · ${Math.round(selPlatesTraysAll).toLocaleString('en-US')} platos/charolas · sides`,
        en: `${Math.round(selBurritosAll).toLocaleString('en-US')} burritos · ${Math.round(selPlatesTraysAll).toLocaleString('en-US')} plates/trays · sides`,
      }
    }
    if (/aguacate/.test(n)) {
      return {
        es: 'Super Burritos · Tortas · Super Quesad./Mulitas · Platos · Guacamole',
        en: 'Super Burritos · Tortas · Super Quesad./Mulitas · Plates · Guacamole',
      }
    }
    if (/papelito/.test(n)) {
      return {
        es: `${Math.round(selTortasAll).toLocaleString('en-US')} tortas · platos regulares y desayunos`,
        en: `${Math.round(selTortasAll).toLocaleString('en-US')} tortas · regular plates & breakfasts`,
      }
    }
    if (isHistoricalMassBalanceItem({ id: String(inv.id), name: inv.name })) {
      return {
        es: 'Autoservicio / Salsabar (medido vs. ritmo propio por cada $1k venta)',
        en: 'Self-Serve / Salsa Bar (measured vs. store own rate per $1k sales)',
      }
    }
    return {
      es: 'Recetas directas cobradas en Toast POS',
      en: 'Direct recipes billed in Toast POS',
    }
  }

  // 7. Evaluar cada producto en las 15 sucursales y consolidar para `selectedStores`
  const productRows: ExecutiveProductComparisonRow[] = []

  for (const itemId of eligibleItemIds) {
    const inv = invById.get(itemId)
    if (!inv) continue
    const proteinKey = PROTEIN_ID_TO_KEY.get(itemId) || null
    const isMeat = proteinKey !== null
    const isPapelito = itemId === PAPELITO_ITEM_ID
    const isMassBalance = !isMeat && massBalanceItemIdSet.has(itemId)
    const category = classifyProductCategory(inv, isMeat)
    const refBagLbs = proteinKey
      ? getHistoricalMeatBagLbs(proteinKey, endDate, MEAT_DEFAULT_BAG_LBS[proteinKey])
      : 0
    const uMeta = buildUnitLabels(inv, isPapelito, proteinKey)
    if (proteinKey && refBagLbs > 0 && refBagLbs !== uMeta.packSizeQty) {
      uMeta.packSizeQty = refBagLbs
      uMeta.es = refBagLbs < 1 ? `bolsitas (${Math.round(refBagLbs * 16)} oz)` : `bolsas (${refBagLbs} lb)`
      uMeta.en = refBagLbs < 1 ? `pouches (${Math.round(refBagLbs * 16)} oz)` : `bags (${refBagLbs} lb)`
    }
    const yieldPct = isMeat
      ? Number(inv.yield_percent || MEAT_COOKING_YIELDS[proteinKey] * 100)
      : Number(inv.yield_percent || 100)
    const yieldRatio = yieldPct > 0 ? yieldPct / 100 : 1

    let effectivePurchaseCost = Number(inv.purchase_unit_cost || 0)
    let effectiveQpu = Number(inv.quantity_per_unit || 0)
    let matchedHistoricalPrice = false
    const phList = catalog.priceHistoryByItemId.get(itemId)
    if (phList && phList.length > 0) {
      for (const ph of phList) {
        if (ph.effectiveMs <= endWindowInstantMs && ph.cost > 0) {
          effectivePurchaseCost = ph.cost
          if (ph.qpu > 0) effectiveQpu = ph.qpu
          matchedHistoricalPrice = true
        }
      }
    }
    // Escalar costo histórico si la consulta es anterior a BAG_CUTOVER_DATE (2026-07-24) sin historial de precios previo
    if (
      proteinKey &&
      endDate < BAG_CUTOVER_DATE &&
      !matchedHistoricalPrice &&
      refBagLbs > 0 &&
      MEAT_DEFAULT_BAG_LBS[proteinKey] > 0 &&
      Math.abs(refBagLbs - MEAT_DEFAULT_BAG_LBS[proteinKey]) > 0.01
    ) {
      effectivePurchaseCost = effectivePurchaseCost * (refBagLbs / MEAT_DEFAULT_BAG_LBS[proteinKey])
    }
    const papelitoDivisor = effectiveQpu >= 10 ? effectiveQpu : Math.max(1, Number(inv.quantity_per_unit || 60))
    const exactUnitCostStoreUsd = isPapelito ? effectivePurchaseCost / papelitoDivisor : effectivePurchaseCost
    const skuUpper = String(inv.sku || '').trim().toUpperCase()
    const isExternalDirectSupplier =
      catalog.externalSupplierItemIds.has(itemId) ||
      EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS.has(itemId) ||
      DIRECT_PARITY_BODEGA_SKUS.has(skuUpper)
    const bodegaRatio = proteinKey
      ? BODEGA_COST_RATIO_BY_PROTEIN[proteinKey] ?? NON_MEAT_BODEGA_FALLBACK_RATIO
      : isExternalDirectSupplier
        ? 1.0
        : NON_MEAT_BODEGA_FALLBACK_RATIO
    const exactUnitCostBodegaUsd = exactUnitCostStoreUsd * bodegaRatio
    const unitCostStoreUsd = exactUnitCostStoreUsd
    const unitCostBodegaUsd = exactUnitCostBodegaUsd

    const perStoreBreakdown: ProductPerStoreCell[] = []

    // Acumuladores para `selectedStores`
    let selMeasuredStores = 0
    let selNegativeStores = 0
    let selNegOpen = 0
    let selNegArr = 0
    let selNegTrans = 0
    let selNegClose = 0
    let selNegPhys = 0
    let selNegTheoSpanUnits = 0
    let selNegSpanDaysSum = 0
    let selNegMinT0: string | null = null
    let selNegMaxT1: string | null = null
    const selNegInvs = new Set<string>()
    let selSpanDaysSum = 0
    let selMinT0: string | null = null
    let selMaxT1: string | null = null
    let selOpen = 0
    let selArr = 0
    let selTrans = 0
    let selClose = 0
    const selInvs = new Set<string>()
    let selTheoWindowUnits = 0
    let selTheoSpanUnits = 0
    let selPhysSpanUnits = 0
    let selTheoSpanCookedLbs = 0

    for (const st of queriedStores) {
      const isSelectedSt = selectedStoreIdSet.has(st.id)
      const countMap = humanCountsByStoreItem.get(`${st.id}::${itemId}`)
      const sortedDates = countMap ? Array.from(countMap.keys()).sort() : []
      const anchor = resolveAnchor(sortedDates)

      // Consumo teórico en toda la ventana `[startDate, endDate]`
      let stWindowTheoUnits = 0
      for (let d = startDate; d <= endDate; d = addDaysIso(d, 1)) {
        stWindowTheoUnits += dailyTheoUnitsByStoreDate.get(`${st.id}::${d}`)?.get(itemId) || 0
      }

      const storeDailySet = catalog.storeDailyTemplateByStore.get(st.id)
      const isInStoreDailyTemplate = !storeDailySet || storeDailySet.size === 0 || storeDailySet.has(itemId)

      if (!anchor || !countMap) {
        // Si es un insumo opcional fuera de la plantilla diaria de esta tienda (ej. 047W Agua Gavilan o Cafés
        // que solo se cuentan semanalmente en liquids), no reportarlo como falso "Sin Conteo" ni inflar excluidos
        if (!isInStoreDailyTemplate && (stWindowTheoUnits < 0.01 || FOOD_ONLY_LIQUIDS_ITEM_IDS.has(itemId))) {
          continue
        }
        if (isSelectedSt) {
          selTheoWindowUnits += stWindowTheoUnits
        }
        const stMetUnm = storeMetricsMap.get(st.id)
        if (stMetUnm && stWindowTheoUnits > 0.01) {
          stMetUnm.excludedUnmeasuredTheoUsd += stWindowTheoUnits * unitCostStoreUsd
        }
        perStoreBreakdown.push({
          storeId: st.id,
          storeName: st.name,
          hasMeasuredSpan: false,
          spanDays: 0,
          t0: null,
          t1: null,
          openingUnits: null,
          arrivedUnits: 0,
          transferNetUnits: 0,
          closingUnits: null,
          invoiceNumbers: [],
          theoUnits: round2(stWindowTheoUnits),
          physicalUnits: null,
          diffUnits: null,
          diffUnitsPerDay: null,
          diffPct: null,
          theoCostStoreUsd: round2(stWindowTheoUnits * unitCostStoreUsd),
          theoCostBodegaUsd: round2(stWindowTheoUnits * unitCostBodegaUsd),
          physicalCostStoreUsd: null,
          physicalCostBodegaUsd: null,
          diffCostStoreUsd: null,
          diffCostBodegaUsd: null,
          realOzPerTaco: null,
          equivTacosDiff: null,
          status: 'unmeasured',
        })
        continue
      }
      if (isSelectedSt) {
        selTheoWindowUnits += stWindowTheoUnits
      }

      const { t0, t1, spanDays } = anchor
      const openQty = countMap.get(t0)!.qty
      const closeQty = countMap.get(t1)!.qty

      let arrivedQty = 0
      let arrivedMeatLbs = 0
      const stInvs: string[] = []
      for (let d = t0; d < t1; d = addDaysIso(d, 1)) {
        const arrRec = arrivalsByStoreItemDate.get(`${st.id}::${itemId}::${d}`)
        if (arrRec) {
          arrivedQty += arrRec.qty
          if (proteinKey) {
            arrivedMeatLbs += arrRec.qty * getHistoricalMeatBagLbs(proteinKey, d, refBagLbs)
          }
          for (const invTag of arrRec.invoices) {
            if (!stInvs.includes(invTag)) stInvs.push(invTag)
          }
        }
      }
      let transNetQty = 0
      let transMeatLbs = 0
      for (let d = addDaysIso(t0, 1); d <= t1; d = addDaysIso(d, 1)) {
        const trQty = transferNetMap.get(`${st.id}::${itemId}::${d}`)?.netQty || 0
        transNetQty += trQty
        if (proteinKey && trQty !== 0) {
          transMeatLbs += trQty * getHistoricalMeatBagLbs(proteinKey, d, refBagLbs)
        }
      }

      const rawPhysUsed = proteinKey
        ? refBagLbs > 0
          ? (openQty * getHistoricalMeatBagLbs(proteinKey, t0, refBagLbs) +
              arrivedMeatLbs +
              transMeatLbs -
              closeQty * getHistoricalMeatBagLbs(proteinKey, t1, refBagLbs)) /
            refBagLbs
          : 0
        : openQty + arrivedQty + transNetQty - closeQty
      const physUsed = Math.max(0, rawPhysUsed)

      // Ventas netas exactas del tramo (t0, t1] para emparejar denominador % de ventas por insumo
      let itemSpanSalesUsd = 0
      for (let d = addDaysIso(t0, 1); d <= t1; d = addDaysIso(d, 1)) {
        itemSpanSalesUsd += salesByStoreDate.get(`${st.id}::${d}`)?.netSales || 0
      }

      // Calcular esperado teórico (POS) o balance de masas causal en exactamente `(t0, t1]`
      let stSpanTheoUnits = 0
      let stSpanCookedLbs = 0
      let stSpanRawLbs = 0
      let hasMissingPmixDay = false
      let missingMassBalanceBenchmark = false

      if (!isMassBalance) {
        for (let d = addDaysIso(t0, 1); d <= t1; d = addDaysIso(d, 1)) {
          const stDateKey = `${st.id}::${d}`
          const daySalesRec = salesByStoreDate.get(stDateKey)
          const storeHadActivity =
            (daySalesRec?.netSales || 0) > 0 || (daySalesRec?.orderCount || 0) > 0
          if (
            !coveredPmixStoreDates.has(stDateKey) &&
            !verifiedClosedHolidayStDateKeys.has(stDateKey) &&
            (storeHadActivity || missingPmixStoreDates.has(stDateKey))
          ) {
            hasMissingPmixDay = true
            storeMissingPmixDaysSet.get(st.id)?.add(d)
          }
          if (proteinKey) {
            const md = dailyMeatDetailByStoreDate.get(`${st.id}::${d}::${proteinKey}`)
            stSpanRawLbs += md?.rawLbs || 0
            stSpanCookedLbs += md?.cookedLbs || 0
          } else {
            stSpanTheoUnits += dailyTheoUnitsByStoreDate.get(stDateKey)?.get(itemId) || 0
          }
        }
        if (proteinKey) {
          stSpanTheoUnits = refBagLbs > 0 ? stSpanRawLbs / refBagLbs : 0
        }
      } else {
        // Motor causal oficial `calculateCausalMassBalanceFromSeries` (ventana estacional 14d en Champurrado/Aguas,
        // split Lun-Vie vs Sáb+Dom, filtro de picos y llegadas inverosímiles).
        let causalSum = 0
        let daysEvaluated = 0
        let daysWithDetail = 0
        let minSampleCount = Infinity
        for (let d = addDaysIso(t0, 1); d <= t1; d = addDaysIso(d, 1)) {
          const dow = new Date(`${d}T12:00:00Z`).getUTCDay()
          // Sábado se concilia dentro de la llamada del Domingo (Sáb+Dom juntos)
          if (dow === 6 && addDaysIso(d, 1) <= t1) continue
          if (dow === 6) continue
          daysEvaluated++
          const mbRes = getCausalMassBalanceForStoreDate(st.id, d)
          const detail = mbRes.detailsByItemId.get(itemId)
          if (mbRes.status === 'ok' && detail) {
            daysWithDetail++
            causalSum += detail.estimatedUsage
            if (detail.sampleCount < minSampleCount) minSampleCount = detail.sampleCount
          }
        }

        if (daysEvaluated > 0 && daysWithDetail === daysEvaluated && causalSum > 0) {
          stSpanTheoUnits = causalSum
        } else {
          // Respaldo limpio para cajas de baja rotación (ej. Viva Lard, Agua Gavilan, Cafés) donde la mediana diaria es 0
          const lowVelRate =
            itemSpanSalesUsd > 0 ? computeCleanLowVelocityPreRate(st.id, itemId, t0, sortedDates, countMap) : 0
          if (lowVelRate > 0 && itemSpanSalesUsd > 0) {
            stSpanTheoUnits = lowVelRate * (itemSpanSalesUsd / 1000)
          } else {
            // Respaldo POS solo si existe receta directa positiva; JAMÁS fabricar stSpanTheoUnits = physUsed (0% ficticio)
            let posFallback = 0
            for (let d = addDaysIso(t0, 1); d <= t1; d = addDaysIso(d, 1)) {
              posFallback += dailyTheoUnitsByStoreDate.get(`${st.id}::${d}`)?.get(itemId) || 0
            }
            if (posFallback > 0) {
              stSpanTheoUnits = posFallback
            } else if (daysEvaluated > 0 && daysWithDetail === daysEvaluated && minSampleCount >= 3 && physUsed <= 0.05) {
              // Confirmado históricamente consumo ~0 y físico ~0 -> empate exacto en 0
              stSpanTheoUnits = 0
            } else {
              missingMassBalanceBenchmark = true
              stSpanTheoUnits = 0
            }
          }
        }
      }

      if (rawPhysUsed < -0.01) {
        // Anomalía de consumo negativo (Ini + Bodega ± Traslados - Cierre < 0): separar estrictamente de "Sin Conteo"
        // y conservar los números reales y el teórico POS del mismo tramo (t0, t1] sin contaminar totales monetarios.
        const stMetNeg = storeMetricsMap.get(st.id)
        if (stMetNeg) {
          stMetNeg.negativeItemsCount += 1
          if (stSpanTheoUnits > 0) {
            stMetNeg.excludedNegativeTheoUsd += stSpanTheoUnits * unitCostStoreUsd
          }
        }
        if (isSelectedSt) {
          selNegativeStores += 1
          selNegSpanDaysSum += spanDays
          selNegTheoSpanUnits += stSpanTheoUnits
          selNegOpen += openQty
          selNegArr += arrivedQty
          selNegTrans += transNetQty
          selNegClose += closeQty
          selNegPhys += rawPhysUsed
          if (!selNegMinT0 || t0 < selNegMinT0) selNegMinT0 = t0
          if (!selNegMaxT1 || t1 > selNegMaxT1) selNegMaxT1 = t1
          for (const tag of stInvs) selNegInvs.add(tag)
        }
        perStoreBreakdown.push({
          storeId: st.id,
          storeName: st.name,
          hasMeasuredSpan: false,
          spanDays,
          t0,
          t1,
          openingUnits: round2(openQty),
          arrivedUnits: round2(arrivedQty),
          transferNetUnits: round2(transNetQty),
          closingUnits: round2(closeQty),
          invoiceNumbers: stInvs,
          theoUnits: round2(stSpanTheoUnits),
          physicalUnits: round2(rawPhysUsed),
          diffUnits: null,
          diffUnitsPerDay: null,
          diffPct: null,
          theoCostStoreUsd: round2(stSpanTheoUnits * unitCostStoreUsd),
          theoCostBodegaUsd: round2(stSpanTheoUnits * unitCostBodegaUsd),
          physicalCostStoreUsd: null,
          physicalCostBodegaUsd: null,
          diffCostStoreUsd: null,
          diffCostBodegaUsd: null,
          realOzPerTaco: null,
          equivTacosDiff: null,
          hasMissingPmixDay: hasMissingPmixDay || undefined,
          status: 'negative_consumption',
        })
        continue
      }

      // Guardia de cobertura PMIX o falta de tasa histórica causal: nunca fabricar +100% fuga ni 0% artificial
      if (hasMissingPmixDay || missingMassBalanceBenchmark) {
        const stMetSkip = storeMetricsMap.get(st.id)
        if (stMetSkip && stSpanTheoUnits > 0.01) {
          stMetSkip.excludedUnmeasuredTheoUsd += stSpanTheoUnits * unitCostStoreUsd
        }
        perStoreBreakdown.push({
          storeId: st.id,
          storeName: st.name,
          hasMeasuredSpan: false,
          spanDays,
          t0,
          t1,
          openingUnits: round2(openQty),
          arrivedUnits: round2(arrivedQty),
          transferNetUnits: round2(transNetQty),
          closingUnits: round2(closeQty),
          invoiceNumbers: stInvs,
          theoUnits: round2(stSpanTheoUnits),
          physicalUnits: round2(physUsed),
          diffUnits: null,
          diffUnitsPerDay: null,
          diffPct: null,
          theoCostStoreUsd: round2(stSpanTheoUnits * unitCostStoreUsd),
          theoCostBodegaUsd: round2(stSpanTheoUnits * unitCostBodegaUsd),
          physicalCostStoreUsd: round2(physUsed * unitCostStoreUsd),
          physicalCostBodegaUsd: round2(physUsed * unitCostBodegaUsd),
          diffCostStoreUsd: null,
          diffCostBodegaUsd: null,
          realOzPerTaco: null,
          equivTacosDiff: null,
          hasMissingPmixDay: hasMissingPmixDay || undefined,
          status: 'unmeasured',
        })
        continue
      }

      const stTheoCostStoreCheck = stSpanTheoUnits * unitCostStoreUsd
      // Guardia contra conteo copiado (Inicial === Cierre, Llegadas === 0, Traslados === 0 -> físico = 0 frente a >= $50 POS)
      const isCopyPasteSuspect =
        !isMassBalance &&
        physUsed <= 0.01 &&
        stTheoCostStoreCheck >= 50 &&
        Math.abs(openQty - closeQty) <= 0.01 &&
        arrivedQty <= 0.01 &&
        Math.abs(transNetQty) <= 0.01

      if (isCopyPasteSuspect) {
        const stMetSus = storeMetricsMap.get(st.id)
        if (stMetSus) {
          stMetSus.excludedUnmeasuredTheoUsd += stTheoCostStoreCheck
        }
        if (isSelectedSt) {
          addWarning(
            `Posible conteo copiado sin cambio (físico 0 vs teórico $${round2(stTheoCostStoreCheck).toFixed(0)}) en ${st.name} — ${inv.name}; excluido de totales para evitar falso ahorro.`
          )
        }
        perStoreBreakdown.push({
          storeId: st.id,
          storeName: st.name,
          hasMeasuredSpan: false,
          spanDays,
          t0,
          t1,
          openingUnits: round2(openQty),
          arrivedUnits: round2(arrivedQty),
          transferNetUnits: round2(transNetQty),
          closingUnits: round2(closeQty),
          invoiceNumbers: stInvs,
          theoUnits: round2(stSpanTheoUnits),
          physicalUnits: 0,
          diffUnits: null,
          diffUnitsPerDay: null,
          diffPct: null,
          theoCostStoreUsd: round2(stTheoCostStoreCheck),
          theoCostBodegaUsd: round2(stSpanTheoUnits * unitCostBodegaUsd),
          physicalCostStoreUsd: 0,
          physicalCostBodegaUsd: 0,
          diffCostStoreUsd: null,
          diffCostBodegaUsd: null,
          realOzPerTaco: null,
          equivTacosDiff: null,
          isCopyPasteSuspect: true,
          status: 'unmeasured',
        })
        continue
      }

      const stDiffUnits = physUsed - stSpanTheoUnits
      const stDiffPct = stSpanTheoUnits > 0.05 ? (stDiffUnits / stSpanTheoUnits) * 100 : null
      const stTheoCostStore = stSpanTheoUnits * unitCostStoreUsd
      const stTheoCostBodega = stSpanTheoUnits * unitCostBodegaUsd
      const stPhysCostStore = physUsed * unitCostStoreUsd
      const stPhysCostBodega = physUsed * unitCostBodegaUsd
      const stDiffCostStore = stDiffUnits * unitCostStoreUsd
      const stDiffCostBodega = stDiffUnits * unitCostBodegaUsd

      let stRealOzPerTaco: number | null = null
      let stEquivTacosDiff: number | null = null
      if (proteinKey) {
        const bagLbs = refBagLbs
        const physCookedOz = physUsed * bagLbs * yieldRatio * 16
        const theoCookedOz = stSpanCookedLbs * 16
        const pm = calcProteinPortionMetrics({
          proteinOrId: proteinKey,
          physCookedOz,
          theoCookedOz,
        })
        stEquivTacosDiff = Math.round(pm.equivTacos)
        if (theoCookedOz > pm.tacoTargetOz) {
          stRealOzPerTaco = pm.actualAvgOzPerTaco
        }
      }

      const stStatus = evaluateHealthStatus({
        hasMeasuredSpan: true,
        diffPct: stDiffPct,
        diffUnits: stDiffUnits,
        diffCostStoreUsd: stDiffCostStore,
        isChainAggregate: false,
        hasPhysicalUsageWithoutTheo: stSpanTheoUnits <= 0.05 && physUsed > 0.05,
        isZeroExactMatch: stSpanTheoUnits <= 0.05 && physUsed <= 0.05,
      })

      perStoreBreakdown.push({
        storeId: st.id,
        storeName: st.name,
        hasMeasuredSpan: true,
        spanDays,
        t0,
        t1,
        openingUnits: round2(openQty),
        arrivedUnits: round2(arrivedQty),
        transferNetUnits: round2(transNetQty),
        closingUnits: round2(closeQty),
        invoiceNumbers: stInvs,
        theoUnits: round2(stSpanTheoUnits),
        physicalUnits: round2(physUsed),
        diffUnits: round2(stDiffUnits),
        diffUnitsPerDay: round2(stDiffUnits / Math.max(1, spanDays)),
        diffPct: stDiffPct !== null ? round1(stDiffPct) : null,
        theoCostStoreUsd: round2(stTheoCostStore),
        theoCostBodegaUsd: round2(stTheoCostBodega),
        physicalCostStoreUsd: round2(stPhysCostStore),
        physicalCostBodegaUsd: round2(stPhysCostBodega),
        diffCostStoreUsd: round2(stDiffCostStore),
        diffCostBodegaUsd: round2(stDiffCostBodega),
        realOzPerTaco: stRealOzPerTaco,
        equivTacosDiff: stEquivTacosDiff,
        status: stStatus,
      })

      // Acumular en métricas de la sucursal (con % sobre ventas emparejado al tramo exacto de CADA insumo)
      const stMet = storeMetricsMap.get(st.id)!
      stMet.allMeasuredItemsCount += 1
      stMet.allTheoCostStoreUsd += stTheoCostStore
      stMet.allTheoCostBodegaUsd += stTheoCostBodega
      stMet.allPhysicalCostStoreUsd += stPhysCostStore
      stMet.allPhysicalCostBodegaUsd += stPhysCostBodega
      stMet.allDiffCostStoreUsd += stDiffCostStore
      stMet.allDiffCostBodegaUsd += stDiffCostBodega

      if (itemSpanSalesUsd > 0) {
        const itemTheoPctStore = (stTheoCostStore / itemSpanSalesUsd) * 100
        const itemPhysPctStore = (stPhysCostStore / itemSpanSalesUsd) * 100
        const itemTheoPctBodega = (stTheoCostBodega / itemSpanSalesUsd) * 100
        const itemPhysPctBodega = (stPhysCostBodega / itemSpanSalesUsd) * 100
        stMet.theoPctSumStore += itemTheoPctStore
        stMet.physPctSumStore += itemPhysPctStore
        stMet.theoPctSumBodega += itemTheoPctBodega
        stMet.physPctSumBodega += itemPhysPctBodega
        if (isMassBalance) {
          stMet.salsabarTheoPctSumStore += itemTheoPctStore
          stMet.salsabarTheoPctSumBodega += itemTheoPctBodega
        } else {
          stMet.posRecipeTheoPctSumStore += itemTheoPctStore
          stMet.posRecipeTheoPctSumBodega += itemTheoPctBodega
        }
      }

      // Registrar tramo en histograma modal de la sucursal (todos los insumos medidos)
      let allSpanMap = storeAllSpanCounts.get(st.id)
      if (!allSpanMap) {
        allSpanMap = new Map()
        storeAllSpanCounts.set(st.id, allSpanMap)
      }
      const spanKey = `${t0}::${t1}`
      const prevAllBucket = allSpanMap.get(spanKey)
      allSpanMap.set(spanKey, {
        t0,
        t1,
        spanDays,
        count: (prevAllBucket?.count || 0) + 1,
        meatCount: (prevAllBucket?.meatCount || 0) + (proteinKey ? 1 : 0),
      })

      if (proteinKey) {
        const bagLbs = refBagLbs
        stMet.meatsMeasuredCount += 1
        stMet.meatsTheoBags += stSpanTheoUnits
        stMet.meatsPhysicalBags += physUsed
        stMet.meatsTheoRawLbs += stSpanTheoUnits * bagLbs
        stMet.meatsPhysicalRawLbs += physUsed * bagLbs
        stMet.meatsTheoCostStoreUsd += stTheoCostStore
        stMet.meatsTheoCostBodegaUsd += stTheoCostBodega
        stMet.meatsPhysicalCostStoreUsd += stPhysCostStore
        stMet.meatsPhysicalCostBodegaUsd += stPhysCostBodega
        stMet.meatsDiffCostStoreUsd += stDiffCostStore
        stMet.meatsDiffCostBodegaUsd += stDiffCostBodega
        stMet.meatsEquivTacosDiff += stEquivTacosDiff || 0
        if (proteinKey === 'asada') {
          stMet.asadaRealOzPerTaco = stRealOzPerTaco
        }
      }

      if (isSelectedSt) {
        selMeasuredStores += 1
        selSpanDaysSum += spanDays
        if (!selMinT0 || t0 < selMinT0) selMinT0 = t0
        if (!selMaxT1 || t1 > selMaxT1) selMaxT1 = t1
        selOpen += openQty
        selArr += arrivedQty
        selTrans += transNetQty
        selClose += closeQty
        for (const tag of stInvs) selInvs.add(tag)
        selTheoSpanUnits += stSpanTheoUnits
        selPhysSpanUnits += physUsed
        selTheoSpanCookedLbs += stSpanCookedLbs
      }
    }

    const hasMeasured = selMeasuredStores > 0
    const avgSpanDays = hasMeasured
      ? Math.max(1, round1(selSpanDaysSum / selMeasuredStores))
      : selNegativeStores > 0
        ? Math.max(1, round1(selNegSpanDaysSum / selNegativeStores))
        : windowDays
    const effectiveTheoUnits = hasMeasured
      ? selTheoSpanUnits
      : selNegativeStores > 0
        ? selNegTheoSpanUnits
        : selTheoWindowUnits
    const diffUnits = hasMeasured ? selPhysSpanUnits - selTheoSpanUnits : 0
    const diffUnitsPerDay = hasMeasured ? diffUnits / Math.max(1, avgSpanDays) : 0
    const diffPct = hasMeasured && selTheoSpanUnits > 0.05 ? (diffUnits / selTheoSpanUnits) * 100 : null
    const efficiencyPct =
      hasMeasured && selPhysSpanUnits > 0.05 ? (selTheoSpanUnits / selPhysSpanUnits) * 100 : null

    const theoBaseQty = effectiveTheoUnits * uMeta.packSizeQty
    const physBaseQty = (hasMeasured ? selPhysSpanUnits : selNegPhys) * uMeta.packSizeQty
    const diffBaseQty = diffUnits * uMeta.packSizeQty

    const theoCostStore = effectiveTheoUnits * unitCostStoreUsd
    const theoCostBodega = effectiveTheoUnits * unitCostBodegaUsd
    const physCostStore = selPhysSpanUnits * unitCostStoreUsd
    const physCostBodega = selPhysSpanUnits * unitCostBodegaUsd
    const diffCostStore = hasMeasured ? diffUnits * unitCostStoreUsd : 0
    const diffCostBodega = hasMeasured ? diffUnits * unitCostBodegaUsd : 0

    let equivTacos15Oz: number | null = null
    let equivBurritos6Oz: number | null = null
    let realAvgOzPerTaco: number | null = null
    let realAvgOzPerBurrito: number | null = null
    let physCookedLbsEquiv: number | null = null
    const proteinScoopSpec = proteinKey ? getProteinScoopSpec(proteinKey) : null
    const tacoTargetOz: number | null = proteinScoopSpec ? proteinScoopSpec.tacoOz : null
    const burritoTargetOz: number | null = proteinScoopSpec ? proteinScoopSpec.burritoOz : null

    if (proteinKey && hasMeasured) {
      const bagLbs = refBagLbs
      const exactPhysCookedLbs = selPhysSpanUnits * bagLbs * yieldRatio
      physCookedLbsEquiv = round2(exactPhysCookedLbs)
      const physCookedOz = exactPhysCookedLbs * 16
      const theoCookedOz = selTheoSpanCookedLbs * 16
      const pm = calcProteinPortionMetrics({
        proteinOrId: proteinKey,
        physCookedOz,
        theoCookedOz,
      })
      equivTacos15Oz = Math.round(pm.equivTacos)
      equivBurritos6Oz = Math.round(pm.equivBurritos)
      if (theoCookedOz > pm.tacoTargetOz) {
        realAvgOzPerTaco = pm.actualAvgOzPerTaco
        realAvgOzPerBurrito = pm.actualAvgOzPerBurrito
      }
    }

    const isRowNegativeOnly = !hasMeasured && selNegativeStores > 0
    const rowStatus = evaluateHealthStatus({
      hasMeasuredSpan: hasMeasured,
      diffPct,
      diffUnits: hasMeasured ? diffUnits : null,
      diffCostStoreUsd: hasMeasured ? diffCostStore : null,
      isChainAggregate: selMeasuredStores > 1,
      hasPhysicalUsageWithoutTheo: hasMeasured && selTheoSpanUnits <= 0.05 && selPhysSpanUnits > 0.05,
      isZeroExactMatch: selTheoSpanUnits <= 0.05 && selPhysSpanUnits <= 0.05,
      isNegativeConsumption: isRowNegativeOnly,
    })

    let comparisonNoteEs = 'Sin segundo conteo físico en el periodo'
    let comparisonNoteEn = 'Missing second physical count in period'

    if (hasMeasured) {
      if (proteinKey && proteinScoopSpec && realAvgOzPerTaco !== null && equivTacos15Oz !== null) {
        const signTacos = equivTacos15Oz >= 0 ? `+${equivTacos15Oz.toLocaleString('en-US')}` : equivTacos15Oz.toLocaleString('en-US')
        const tMeta = proteinScoopSpec.tacoOz.toFixed(2)
        const bMeta = proteinScoopSpec.burritoOz.toFixed(2)
        comparisonNoteEs = `Porción real: ${realAvgOzPerTaco.toFixed(2)} oz/taco (meta ${tMeta} oz) · ${realAvgOzPerBurrito?.toFixed(2)} oz/burrito (meta ${bMeta} oz) · Equiv. ${signTacos} tacos`
        comparisonNoteEn = `Actual portion: ${realAvgOzPerTaco.toFixed(2)} oz/taco (${tMeta} oz std) · ${realAvgOzPerBurrito?.toFixed(2)} oz/burrito (${bMeta} oz std) · Equiv. ${signTacos} tacos`
      } else {
        const signBase = diffBaseQty >= 0 ? `+${round1(diffBaseQty).toLocaleString('en-US')}` : round1(diffBaseQty).toLocaleString('en-US')
        const signDay = diffUnitsPerDay >= 0 ? `+${round1(diffUnitsPerDay)}` : `${round1(diffUnitsPerDay)}`
        comparisonNoteEs = `Diferencia: ${signBase} ${uMeta.baseMeasure} (${signDay}/día)`
        comparisonNoteEn = `Difference: ${signBase} ${uMeta.baseMeasure} (${signDay}/day)`
      }
      if (selNegativeStores > 0) {
        comparisonNoteEs += ` · ${selNegativeStores} tienda(s) con consumo negativo (revisar factura/conteo)`
        comparisonNoteEn += ` · ${selNegativeStores} store(s) with negative usage (check invoice/count)`
      }
    } else if (isRowNegativeOnly) {
      const negTransPart = Math.abs(selNegTrans) > 0.01 ? ` ${selNegTrans > 0 ? '+' : ''}${round1(selNegTrans)}` : ''
      const formulaTxt = `(${round1(selNegOpen)} + ${round1(selNegArr)}${negTransPart} − ${round1(selNegClose)} = ${round1(selNegPhys)})`
      comparisonNoteEs = `Consumo negativo ${formulaTxt}: falta factura QBO, traslado o error de captura`
      comparisonNoteEn = `Negative usage ${formulaTxt}: missing QBO invoice, transfer, or count typo`
    }

    const related = buildRelatedDishesLabel(inv, proteinKey)

    // Evitar filas completamente muertas o ítems semanales `liquids` sin conteo ni plantilla diaria en las tiendas seleccionadas
    const anySelectedHasDailyTemplate = selectedStores.some((s) => {
      const sSet = catalog.storeDailyTemplateByStore.get(s.id)
      return Boolean(sSet && sSet.has(itemId))
    })
    if (
      perStoreBreakdown.length === 0 ||
      (!hasMeasured &&
        !isRowNegativeOnly &&
        !anySelectedHasDailyTemplate &&
        FOOD_ONLY_LIQUIDS_ITEM_IDS.has(itemId)) ||
      (!hasMeasured && !isRowNegativeOnly && effectiveTheoUnits < 0.01 && (!isMassBalance || !anySelectedHasDailyTemplate))
    ) {
      continue
    }

    productRows.push({
      itemId,
      sku: String(inv.sku || ''),
      name: String(inv.name || ''),
      category,
      isMeat,
      proteinKey,
      measurementMode: isMassBalance ? 'salsabar_benchmark' : 'pos_recipe',
      unitLabelEs: uMeta.es,
      unitLabelEn: uMeta.en,
      packSizeQty: uMeta.packSizeQty,
      baseMeasure: uMeta.baseMeasure,
      yieldPct: round1(yieldPct),
      unitCostStoreUsd: round2(unitCostStoreUsd),
      unitCostBodegaUsd: round2(unitCostBodegaUsd),
      relatedDishesEs: related.es,
      relatedDishesEn: related.en,
      hasMeasuredSpan: hasMeasured,
      measuredStoresCount: selMeasuredStores,
      negativeStoresCount: selNegativeStores,
      spanDaysAvg: avgSpanDays,
      anchorStart: hasMeasured ? selMinT0 : selNegMinT0,
      anchorEnd: hasMeasured ? selMaxT1 : selNegMaxT1,
      openingUnits: round2(hasMeasured ? selOpen : selNegOpen),
      arrivedUnits: round2(hasMeasured ? selArr : selNegArr),
      transferNetUnits: round2(hasMeasured ? selTrans : selNegTrans),
      closingUnits: round2(hasMeasured ? selClose : selNegClose),
      invoiceNumbers: Array.from(hasMeasured ? selInvs : selNegInvs).slice(0, 20),
      theoWindowUnits: round2(selTheoWindowUnits),
      theoUnits: round2(effectiveTheoUnits),
      theoBaseQty: round2(theoBaseQty),
      theoCookedLbs: proteinKey ? round2(selTheoSpanCookedLbs) : null,
      theoCostStoreUsd: round2(theoCostStore),
      theoCostBodegaUsd: round2(theoCostBodega),
      physicalUnits: round2(hasMeasured ? selPhysSpanUnits : selNegPhys),
      physicalBaseQty: round2(physBaseQty),
      physicalCookedLbsEquiv: physCookedLbsEquiv,
      physicalCostStoreUsd: round2(physCostStore),
      physicalCostBodegaUsd: round2(physCostBodega),
      diffUnits: round2(diffUnits),
      diffUnitsPerDay: round2(diffUnitsPerDay),
      diffBaseQty: round2(diffBaseQty),
      diffPct: diffPct !== null ? round1(diffPct) : null,
      efficiencyPct: efficiencyPct !== null ? round1(efficiencyPct) : null,
      diffCostStoreUsd: round2(diffCostStore),
      diffCostBodegaUsd: round2(diffCostBodega),
      equivTacos15Oz,
      equivBurritos6Oz,
      realAvgOzPerTaco,
      realAvgOzPerBurrito,
      tacoTargetOz,
      burritoTargetOz,
      comparisonNoteEs,
      comparisonNoteEn,
      status: rowStatus,
      perStoreBreakdown,
    })
  }

  // Ordenar productos: primero las carnes por impacto en $, luego el resto por impacto en $ descendente
  productRows.sort((a, b) => {
    if (a.hasMeasuredSpan !== b.hasMeasuredSpan) return a.hasMeasuredSpan ? -1 : 1
    if (a.proteinKey === 'asada') return -1
    if (b.proteinKey === 'asada') return 1
    return b.diffCostStoreUsd - a.diffCostStoreUsd
  })

  // 8. Consolidar KPIs globales para `selectedStores`
  const selSalesUsd = round2(
    selectedStores.reduce((a, s) => a + (storeMetricsMap.get(s.id)?.netSalesUsd || 0), 0)
  )
  const selOrderCount = selectedStores.reduce(
    (a, s) => a + (storeMetricsMap.get(s.id)?.orderCount || 0),
    0
  )

  const measuredProducts = productRows.filter((r) => r.hasMeasuredSpan)
  const measuredMeats = measuredProducts.filter((r) => r.proteinKey !== null)

  const totalTheoCostStore = round2(measuredProducts.reduce((a, r) => a + r.theoCostStoreUsd, 0))
  const totalTheoCostBodega = round2(measuredProducts.reduce((a, r) => a + r.theoCostBodegaUsd, 0))
  const totalPhysCostStore = round2(measuredProducts.reduce((a, r) => a + r.physicalCostStoreUsd, 0))
  const totalPhysCostBodega = round2(measuredProducts.reduce((a, r) => a + r.physicalCostBodegaUsd, 0))
  const totalVarCostStore = round2(totalPhysCostStore - totalTheoCostStore)
  const totalVarCostBodega = round2(totalPhysCostBodega - totalTheoCostBodega)

  const dishFamilies: ExecutiveDishFamilySummary[] = FAMILY_ORDER.map((fk) => {
    const b = familyAcc.get(fk)!
    const topItems = Array.from(b.itemsMap.entries())
      .map(([itemName, v]) => ({
        itemName,
        ordersSold: round1(v.ordersSold),
        exactUnitsServed: round1(v.exactUnitsServed),
        netSalesUsd: round2(v.netSalesUsd),
      }))
      .sort((x, y) => y.exactUnitsServed - x.exactUnitsServed)
      .slice(0, 25)

    return {
      familyKey: fk,
      ordersSold: round1(b.ordersSold),
      exactUnitsServed: round1(b.exactUnitsServed),
      netSalesUsd: round2(b.netSalesUsd),
      meatCookedLbs: round2(b.meatCookedLbs),
      meatRawLbs: round2(b.meatRawLbs),
      shareOfSalesPct: selSalesUsd > 0 ? round1((b.netSalesUsd / selSalesUsd) * 100) : 0,
      topItems,
    }
  })

  // 9. Resolver tramo modal principal por sucursal (todos los insumos medidos) y construir tabla comparativa (`storeRows`)
  const storePrimarySpanMap = new Map<number, { t0: string; t1: string; spanDays: number; salesUsd: number }>()
  for (const st of queriedStores) {
    const buckets = storeAllSpanCounts.get(st.id)
    let best: { t0: string; t1: string; spanDays: number; count: number; meatCount: number } | null = null
    if (buckets) {
      for (const cand of buckets.values()) {
        if (
          !best ||
          cand.count > best.count ||
          (cand.count === best.count && cand.meatCount > best.meatCount) ||
          (cand.count === best.count &&
            cand.meatCount === best.meatCount &&
            Math.abs(cand.spanDays - windowDays) < Math.abs(best.spanDays - windowDays))
        ) {
          best = cand
        }
      }
    }
    if (best) {
      let sSpanSales = 0
      for (let dt = addDaysIso(best.t0, 1); dt <= best.t1; dt = addDaysIso(dt, 1)) {
        sSpanSales += salesByStoreDate.get(`${st.id}::${dt}`)?.netSales || 0
      }
      storePrimarySpanMap.set(st.id, {
        t0: best.t0,
        t1: best.t1,
        spanDays: best.spanDays,
        salesUsd: sSpanSales,
      })
    }
  }

  const storeRows: ExecutiveStoreComparisonRow[] = queriedStores.map((st) => {
    const m = storeMetricsMap.get(st.id)!
    const d = storeDishCounters.get(st.id)!
    const hasMeas = m.allMeasuredItemsCount > 0
    const pSpanStore = storePrimarySpanMap.get(st.id)
    const storeSpanSalesUsd = pSpanStore ? pSpanStore.salesUsd : hasMeas ? m.netSalesUsd : 0
    // Porcentajes exactos emparejados por tramo de cada insumo (Σ itemCost_i / itemSpanSales_i * 100)
    const storeTheoPctOfSales =
      hasMeas && m.theoPctSumStore > 0 ? round1(m.theoPctSumStore) : hasMeas && storeSpanSalesUsd > 0 ? 0 : null
    const storePhysPctOfSales =
      hasMeas && (m.physPctSumStore > 0 || storeSpanSalesUsd > 0) ? round1(m.physPctSumStore) : null
    const storeTheoPctOfSalesBodega =
      hasMeas && m.theoPctSumBodega > 0 ? round1(m.theoPctSumBodega) : hasMeas && storeSpanSalesUsd > 0 ? 0 : null
    const storePhysPctOfSalesBodega =
      hasMeas && (m.physPctSumBodega > 0 || storeSpanSalesUsd > 0) ? round1(m.physPctSumBodega) : null
    const stFcCache = fcCacheByStoreId.get(st.id)
    const stVentasFoodCostUsd = round2(stFcCache?.foodCost || 0)
    const stVentasFoodCostPct =
      stFcCache && stFcCache.sales > 0 ? round1((stFcCache.foodCost / stFcCache.sales) * 100) : null
    const meatsDiffBags = m.meatsPhysicalBags - m.meatsTheoBags
    const meatsDiffLbs = m.meatsPhysicalRawLbs - m.meatsTheoRawLbs
    const meatsDiffPct = m.meatsTheoRawLbs > 0.5 ? (meatsDiffLbs / m.meatsTheoRawLbs) * 100 : null
    const allDiffPctRaw =
      m.allTheoCostStoreUsd > 1
        ? ((m.allPhysicalCostStoreUsd - m.allTheoCostStoreUsd) / m.allTheoCostStoreUsd) * 100
        : null
    const allDiffPct = allDiffPctRaw !== null ? round1(allDiffPctRaw) : null
    const allEff = m.allPhysicalCostStoreUsd > 1 ? (m.allTheoCostStoreUsd / m.allPhysicalCostStoreUsd) * 100 : null
    const allDiffPctBodegaRaw =
      m.allTheoCostBodegaUsd > 1
        ? ((m.allPhysicalCostBodegaUsd - m.allTheoCostBodegaUsd) / m.allTheoCostBodegaUsd) * 100
        : null
    const allDiffPctBodega = allDiffPctBodegaRaw !== null ? round1(allDiffPctBodegaRaw) : null
    const allEffBodega =
      m.allPhysicalCostBodegaUsd > 1 ? (m.allTheoCostBodegaUsd / m.allPhysicalCostBodegaUsd) * 100 : null

    const stStatus = evaluateHealthStatus({
      hasMeasuredSpan: hasMeas,
      diffPct: allDiffPctRaw ?? meatsDiffPct,
      hasPhysicalUsageWithoutTheo: hasMeas && m.allTheoCostStoreUsd <= 1 && m.allPhysicalCostStoreUsd > 1,
      isZeroExactMatch: hasMeas && m.allTheoCostStoreUsd <= 1 && m.allPhysicalCostStoreUsd <= 1,
      isNegativeConsumption: !hasMeas && m.negativeItemsCount > 0,
    })

    const stMissingPmixCount = storeMissingPmixDaysSet.get(st.id)?.size || 0
    const stEffStart = pSpanStore ? addDaysIso(pSpanStore.t0, 1) : null
    const stEffEnd = pSpanStore ? pSpanStore.t1 : null

    return {
      storeId: st.id,
      storeName: st.name,
      netSalesUsd: m.netSalesUsd,
      orderCount: m.orderCount,
      tacosSold: Math.round(d.tacos),
      burritosSold: Math.round(d.burritos),
      tortasSold: Math.round(d.tortas),
      quesadillasMulitasSopesSold: Math.round(d.quesadillas + d.mulitas + d.sopes),
      platesNachosTraysSold: Math.round(d.platesNachosTrays),
      meatsMeasuredCount: m.meatsMeasuredCount,
      meatsTheoBags: round1(m.meatsTheoBags),
      meatsPhysicalBags: round1(m.meatsPhysicalBags),
      meatsDiffBags: round1(meatsDiffBags),
      meatsTheoRawLbs: round1(m.meatsTheoRawLbs),
      meatsPhysicalRawLbs: round1(m.meatsPhysicalRawLbs),
      meatsDiffRawLbs: round1(meatsDiffLbs),
      meatsDiffPct: meatsDiffPct !== null ? round1(meatsDiffPct) : null,
      meatsTheoCostStoreUsd: round2(m.meatsTheoCostStoreUsd),
      meatsTheoCostBodegaUsd: round2(m.meatsTheoCostBodegaUsd),
      meatsPhysicalCostStoreUsd: round2(m.meatsPhysicalCostStoreUsd),
      meatsPhysicalCostBodegaUsd: round2(m.meatsPhysicalCostBodegaUsd),
      meatsDiffCostStoreUsd: round2(m.meatsDiffCostStoreUsd),
      meatsDiffCostBodegaUsd: round2(m.meatsDiffCostBodegaUsd),
      meatsEquivTacosDiff: Math.round(m.meatsEquivTacosDiff),
      asadaRealOzPerTaco: m.asadaRealOzPerTaco,
      allMeasuredItemsCount: m.allMeasuredItemsCount,
      negativeItemsCount: m.negativeItemsCount,
      allTheoCostStoreUsd: round2(m.allTheoCostStoreUsd),
      allTheoCostBodegaUsd: round2(m.allTheoCostBodegaUsd),
      allPhysicalCostStoreUsd: round2(m.allPhysicalCostStoreUsd),
      allPhysicalCostBodegaUsd: round2(m.allPhysicalCostBodegaUsd),
      allDiffCostStoreUsd: round2(m.allDiffCostStoreUsd),
      allDiffCostBodegaUsd: round2(m.allDiffCostBodegaUsd),
      matchedSpanSalesUsd: round2(storeSpanSalesUsd),
      ventasFoodCostUsd: stVentasFoodCostUsd,
      ventasFoodCostPct: stVentasFoodCostPct,
      theoPctOfSales: storeTheoPctOfSales,
      physicalPctOfSales: storePhysPctOfSales,
      theoPctOfSalesBodega: storeTheoPctOfSalesBodega,
      physicalPctOfSalesBodega: storePhysPctOfSalesBodega,
      excludedUnmeasuredTheoUsd: round2(m.excludedUnmeasuredTheoUsd),
      excludedNegativeTheoUsd: round2(m.excludedNegativeTheoUsd),
      spanDaysPrimary: pSpanStore ? pSpanStore.spanDays : null,
      effectiveSpanStart: stEffStart,
      effectiveSpanEnd: stEffEnd,
      missingPmixDaysCount: stMissingPmixCount,
      allDiffPct,
      allDiffPctBodega,
      allEfficiencyPct: allEff !== null ? round1(allEff) : null,
      allEfficiencyPctBodega: allEffBodega !== null ? round1(allEffBodega) : null,
      status: stStatus,
    }
  })

  // Incluir TODA sucursal seleccionada con al menos 1 insumo medido (elimina contradicción 0.0% KPI vs 25.0% storeRow)
  const measuredStoresCount = selectedStores.filter(
    (s) => (storeMetricsMap.get(s.id)?.allMeasuredItemsCount || 0) > 0
  ).length

  // Ponderar por ventas de cada sucursal usando sus porcentajes exactos emparejados por tramo de cada insumo
  let matchedSpanSalesUsd = 0
  let weightedTheoStoreNum = 0
  let weightedPhysStoreNum = 0
  let weightedTheoBodegaNum = 0
  let weightedPhysBodegaNum = 0
  let weightedPosRecipeTheoStoreNum = 0
  let weightedSalsabarTheoStoreNum = 0
  let weightedPosRecipeTheoBodegaNum = 0
  let weightedSalsabarTheoBodegaNum = 0
  let totalExcludedUnmeasuredTheoUsd = 0
  let totalExcludedNegativeTheoUsd = 0
  let totalMissingPmixDaysCount = 0
  const selectedSpanHistogram = new Map<string, { effStart: string; effEnd: string; count: number }>()

  for (const s of selectedStores) {
    const sm = storeMetricsMap.get(s.id)
    if (!sm) continue
    totalExcludedUnmeasuredTheoUsd += sm.excludedUnmeasuredTheoUsd
    totalExcludedNegativeTheoUsd += sm.excludedNegativeTheoUsd
    totalMissingPmixDaysCount += storeMissingPmixDaysSet.get(s.id)?.size || 0
    if (sm.allMeasuredItemsCount <= 0) continue

    const pSpan = storePrimarySpanMap.get(s.id)
    const stSalesWeight = pSpan ? pSpan.salesUsd : sm.netSalesUsd
    if (pSpan) {
      const effStart = addDaysIso(pSpan.t0, 1)
      const effEnd = pSpan.t1
      const hk = `${effStart}::${effEnd}`
      const prevH = selectedSpanHistogram.get(hk)
      selectedSpanHistogram.set(hk, { effStart, effEnd, count: (prevH?.count || 0) + 1 })
    }
    if (stSalesWeight <= 0) continue

    matchedSpanSalesUsd += stSalesWeight
    weightedTheoStoreNum += stSalesWeight * (sm.theoPctSumStore / 100)
    weightedPhysStoreNum += stSalesWeight * (sm.physPctSumStore / 100)
    weightedTheoBodegaNum += stSalesWeight * (sm.theoPctSumBodega / 100)
    weightedPhysBodegaNum += stSalesWeight * (sm.physPctSumBodega / 100)
    weightedPosRecipeTheoStoreNum += stSalesWeight * (sm.posRecipeTheoPctSumStore / 100)
    weightedSalsabarTheoStoreNum += stSalesWeight * (sm.salsabarTheoPctSumStore / 100)
    weightedPosRecipeTheoBodegaNum += stSalesWeight * (sm.posRecipeTheoPctSumBodega / 100)
    weightedSalsabarTheoBodegaNum += stSalesWeight * (sm.salsabarTheoPctSumBodega / 100)
  }

  let modalEffSpan: { effStart: string; effEnd: string; count: number } | null = null
  for (const cand of selectedSpanHistogram.values()) {
    if (!modalEffSpan || cand.count > modalEffSpan.count) {
      modalEffSpan = cand
    }
  }
  const effectiveSpanStart = modalEffSpan ? modalEffSpan.effStart : null
  const effectiveSpanEnd = modalEffSpan ? modalEffSpan.effEnd : null
  const isSpanDifferentFromWindow = Boolean(
    effectiveSpanStart && effectiveSpanEnd && (effectiveSpanStart !== startDate || effectiveSpanEnd !== endDate)
  )

  if (totalMissingPmixDaysCount > 0) {
    addWarning(
      `Faltan datos PMIX en ${totalMissingPmixDaysCount} tienda-día(s); las celdas afectadas se marcaron como Sin Conteo para evitar falsas fugas del 100%.`
    )
  }
  if (totalExcludedNegativeTheoUsd >= 50) {
    addWarning(
      `Se excluyeron $${round2(totalExcludedNegativeTheoUsd).toFixed(0)} de costo teórico en ítems con consumo negativo (revisar facturas QBO o conteos) para no distorsionar la varianza.`
    )
  }

  let ventasFoodCostSalesUsd = 0
  let ventasFoodCostUsd = 0
  let ventasPackagingCostUsd = 0
  for (const s of selectedStores) {
    const fc = fcCacheByStoreId.get(s.id)
    if (!fc) continue
    ventasFoodCostSalesUsd += fc.sales
    ventasFoodCostUsd += fc.foodCost
    ventasPackagingCostUsd += fc.packagingCost
  }
  ventasFoodCostSalesUsd = round2(ventasFoodCostSalesUsd)
  ventasFoodCostUsd = round2(ventasFoodCostUsd)
  ventasPackagingCostUsd = round2(ventasPackagingCostUsd)
  const ventasFoodCostPct =
    ventasFoodCostSalesUsd > 0 ? round1((ventasFoodCostUsd / ventasFoodCostSalesUsd) * 100) : null
  const ventasPackagingPct =
    ventasFoodCostSalesUsd > 0 ? round1((ventasPackagingCostUsd / ventasFoodCostSalesUsd) * 100) : null

  const posRecipeTheoCostStore = round2(
    measuredProducts
      .filter((r) => r.measurementMode === 'pos_recipe')
      .reduce((a, r) => a + r.theoCostStoreUsd, 0)
  )
  const posRecipeTheoCostBodega = round2(
    measuredProducts
      .filter((r) => r.measurementMode === 'pos_recipe')
      .reduce((a, r) => a + r.theoCostBodegaUsd, 0)
  )
  const salsabarTheoCostStore = round2(
    measuredProducts
      .filter((r) => r.measurementMode === 'salsabar_benchmark')
      .reduce((a, r) => a + r.theoCostStoreUsd, 0)
  )
  const salsabarTheoCostBodega = round2(
    measuredProducts
      .filter((r) => r.measurementMode === 'salsabar_benchmark')
      .reduce((a, r) => a + r.theoCostBodegaUsd, 0)
  )

  const kpiTheoPctOfSales =
    matchedSpanSalesUsd > 0 ? round2((weightedTheoStoreNum / matchedSpanSalesUsd) * 100) : 0
  const kpiPhysPctOfSales =
    matchedSpanSalesUsd > 0 ? round2((weightedPhysStoreNum / matchedSpanSalesUsd) * 100) : 0
  const kpiTheoPctOfSalesBodega =
    matchedSpanSalesUsd > 0 ? round2((weightedTheoBodegaNum / matchedSpanSalesUsd) * 100) : 0
  const kpiPhysPctOfSalesBodega =
    matchedSpanSalesUsd > 0 ? round2((weightedPhysBodegaNum / matchedSpanSalesUsd) * 100) : 0

  const famGetUnits = (fk: ExecutiveDishFamilyKey) =>
    Math.round(familyAcc.get(fk)?.exactUnitsServed || 0)

  const totalFoodUnitsSold =
    famGetUnits('tacos') +
    famGetUnits('burritos') +
    famGetUnits('quesadillas') +
    famGetUnits('mulitas') +
    famGetUnits('sopes') +
    famGetUnits('tortas') +
    famGetUnits('plates_breakfast_nachos') +
    famGetUnits('party_trays_lbs') +
    famGetUnits('sides_extras')

  const meatsTheoBags = round1(measuredMeats.reduce((a, r) => a + r.theoUnits, 0))
  const meatsPhysBags = round1(measuredMeats.reduce((a, r) => a + r.physicalUnits, 0))
  const meatsTheoRawLbs = round1(measuredMeats.reduce((a, r) => a + r.theoBaseQty, 0))
  const meatsPhysRawLbs = round1(measuredMeats.reduce((a, r) => a + r.physicalBaseQty, 0))
  const meatsTheoCookedLbs = round1(measuredMeats.reduce((a, r) => a + (r.theoCookedLbs || 0), 0))
  const meatsPhysCookedLbs = round1(measuredMeats.reduce((a, r) => a + (r.physicalCookedLbsEquiv || 0), 0))
  const meatsTheoCostStore = round2(measuredMeats.reduce((a, r) => a + r.theoCostStoreUsd, 0))
  const meatsTheoCostBodega = round2(measuredMeats.reduce((a, r) => a + r.theoCostBodegaUsd, 0))
  const meatsPhysCostStore = round2(measuredMeats.reduce((a, r) => a + r.physicalCostStoreUsd, 0))
  const meatsPhysCostBodega = round2(measuredMeats.reduce((a, r) => a + r.physicalCostBodegaUsd, 0))
  const meatsDiffCostStore = round2(meatsPhysCostStore - meatsTheoCostStore)
  const meatsDiffCostBodega = round2(meatsPhysCostBodega - meatsTheoCostBodega)
  const meatsEquivTacos = Math.round(measuredMeats.reduce((a, r) => a + (r.equivTacos15Oz || 0), 0))
  const meatsEquivBurritos = Math.round(measuredMeats.reduce((a, r) => a + (r.equivBurritos6Oz || 0), 0))

  return {
    meta: {
      storeId: singleStore ? String(singleStore.id) : 'all',
      storeNumericId: singleStore ? singleStore.id : null,
      storeName: singleStore
        ? singleStore.name
        : accessScope === 'zone'
          ? `${scopedStores.length} Sucursales (Mi Zona)`
          : `${allStoresSorted.length} Sucursales (Consolidado Cadena)`,
      startDate,
      endDate,
      rangeLabelEs: `${formatShortDateLabelEs(startDate)} al ${formatShortDateLabelEs(endDate)}`,
      windowDays,
      todayBusinessDateLA: todayLA,
      netSalesUsd: selSalesUsd,
      orderCount: selOrderCount,
      measuredStoresCount,
      totalActiveStoresCount: selectedStores.length,
      statusThresholds: TVF_STATUS_THRESHOLDS,
      accessScope,
      allowedStoreCount: scopedStores.length,
      effectiveSpanStart,
      effectiveSpanEnd,
      isSpanDifferentFromWindow,
      missingPmixDaysCount: totalMissingPmixDaysCount,
      pendingTransfersCount,
      warnings,
    },
    storesCatalog: scopedStores.map((s) => ({ id: s.id, name: s.name, code: s.code })),
    kpis: {
      totalFoodUnitsSold,
      tacosTotalSold: famGetUnits('tacos'),
      burritosTotalSold: famGetUnits('burritos'),
      tortasTotalSold: famGetUnits('tortas'),
      quesadillasTotalSold: famGetUnits('quesadillas'),
      mulitasTotalSold: famGetUnits('mulitas'),
      sopesTotalSold: famGetUnits('sopes'),
      platesBreakfastNachosSold: famGetUnits('plates_breakfast_nachos'),
      partyTraysAndLbsSold: famGetUnits('party_trays_lbs'),
      sidesExtrasSold: famGetUnits('sides_extras'),
      aguasDrinksDessertsSold: famGetUnits('aguas_drinks_desserts'),
      ventasFoodCostUsd,
      ventasFoodCostPct,
      ventasPackagingCostUsd,
      ventasPackagingPct,
      ventasFoodCostSalesUsd,
      matchedSpanSalesUsd: round2(matchedSpanSalesUsd),
      theoCostStoreUsd: totalTheoCostStore,
      theoCostBodegaUsd: totalTheoCostBodega,
      posRecipeTheoCostStoreUsd: posRecipeTheoCostStore,
      posRecipeTheoCostBodegaUsd: posRecipeTheoCostBodega,
      salsabarTheoCostStoreUsd: salsabarTheoCostStore,
      salsabarTheoCostBodegaUsd: salsabarTheoCostBodega,
      posRecipeTheoPctOfSales:
        matchedSpanSalesUsd > 0 ? round2((weightedPosRecipeTheoStoreNum / matchedSpanSalesUsd) * 100) : 0,
      posRecipeTheoPctOfSalesBodega:
        matchedSpanSalesUsd > 0 ? round2((weightedPosRecipeTheoBodegaNum / matchedSpanSalesUsd) * 100) : 0,
      salsabarTheoPctOfSales:
        matchedSpanSalesUsd > 0 ? round2((weightedSalsabarTheoStoreNum / matchedSpanSalesUsd) * 100) : 0,
      salsabarTheoPctOfSalesBodega:
        matchedSpanSalesUsd > 0 ? round2((weightedSalsabarTheoBodegaNum / matchedSpanSalesUsd) * 100) : 0,
      excludedUnmeasuredTheoUsd: round2(totalExcludedUnmeasuredTheoUsd),
      excludedNegativeTheoUsd: round2(totalExcludedNegativeTheoUsd),
      missingPmixDaysCount: totalMissingPmixDaysCount,
      pendingTransfersCount,
      warnings,
      theoPctOfSales: kpiTheoPctOfSales,
      theoPctOfSalesBodega: kpiTheoPctOfSalesBodega,
      physicalCostStoreUsd: totalPhysCostStore,
      physicalCostBodegaUsd: totalPhysCostBodega,
      physicalPctOfSales: kpiPhysPctOfSales,
      physicalPctOfSalesBodega: kpiPhysPctOfSalesBodega,
      varianceCostStoreUsd: totalVarCostStore,
      varianceCostBodegaUsd: totalVarCostBodega,
      variancePctOfSales: round2(kpiPhysPctOfSales - kpiTheoPctOfSales),
      variancePctOfSalesBodega: round2(kpiPhysPctOfSalesBodega - kpiTheoPctOfSalesBodega),
      overallEfficiencyPct:
        totalPhysCostStore > 1 ? round1((totalTheoCostStore / totalPhysCostStore) * 100) : null,
      overallEfficiencyPctBodega:
        totalPhysCostBodega > 1 ? round1((totalTheoCostBodega / totalPhysCostBodega) * 100) : null,
      meatsSummary: {
        theoBags: meatsTheoBags,
        physicalBags: meatsPhysBags,
        diffBags: round1(meatsPhysBags - meatsTheoBags),
        theoRawLbs: meatsTheoRawLbs,
        physicalRawLbs: meatsPhysRawLbs,
        diffRawLbs: round1(meatsPhysRawLbs - meatsTheoRawLbs),
        theoCookedLbs: meatsTheoCookedLbs,
        physicalCookedLbsEquiv: meatsPhysCookedLbs,
        theoCostStoreUsd: meatsTheoCostStore,
        theoCostBodegaUsd: meatsTheoCostBodega,
        physicalCostStoreUsd: meatsPhysCostStore,
        physicalCostBodegaUsd: meatsPhysCostBodega,
        diffCostStoreUsd: meatsDiffCostStore,
        diffCostBodegaUsd: meatsDiffCostBodega,
        equivTacos15Oz: meatsEquivTacos,
        equivBurritos6Oz: meatsEquivBurritos,
      },
    },
    dishFamilies,
    productRows,
    storeRows,
  }
}
