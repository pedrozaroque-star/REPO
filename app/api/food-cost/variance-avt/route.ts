/**
 * @module api/food-cost/variance-avt
 * @description Motor Real vs. Teórico (Actual vs. Theoretical / AvT) de varianza de porciones y mermas,
 * ordenando los insumos por pérdida económica real medida en dólares (`$ Loss`), con prioridad #1 en Carne Asada.
 *
 * @businessRules
 * - Requiere sesión autenticada de personal interno mediante `verifyStaffAuth`.
 * - **Ley Telescópica de Conservación de Masa (`D -> D+1` Arrival Lag)**:
 *   * Filtra `inventory_counts` exclusivamente a conteos físicos humanos (excluye `counted_by = 'AUTO_CYCLE_V2'`,
 *     `notes ILIKE '%AUTO_CYCLE%'`, y conteos parciales aislados de sábado `dow === 6` que consolidan en domingo).
 *   * Por cada par `(store_id, inventory_item_id)` con ancla inicial `t0` y cierre `t1` (`t0 < t1`):
 *     - `arrivedUnits = SUM(final_qty ?? adjusted_qty ?? calculated_qty)` de `inventory_orders` con `status IN ('sent', 'received')`
 *       y desfase de llegada **`t0 <= order_date < t1`**, acotado estrictamente a esa misma `store_id`.
 *     - `actualUnits = Math.max(0, Count(t0) + arrivedUnits - Count(t1))`.
 * - **Normalización Física Exacta de las 8 Proteínas (`ACTIVE_PROTEIN_IDS`)**:
 *   * Convierte bolsas físicas (`actualUnits`) a **libras crudas (`lb`)** respetando el corte histórico de gramaje de bolsa
 *     (`2026-07-24`: Pastor `10 -> 5 lb`, Pollo `10 -> 5 lb`, Cabeza `5 -> 2.5 lb`, Lengua `5 -> 2.5 lb`; post-corte usa `MEAT_DEFAULT_BAG_LBS`).
 *   * Compara contra las **libras crudas teóricas reales de Toast POS** en `(t0, t1]` desde `meat_consumption_history` (paginado `.range()`).
 *   * Costo Store USD por lb cruda = `purchase_unit_cost / bagWeightLbs` (ej. Carne Asada `$60 / 10 lb = $6.00/lb`) y Costo Bodega (`PurchaseCost` QBO, ej. `$5.00/lb` Asada).
 *   * Calcula `variance_lbs`, `variance_bags`, `dollar_loss` (Store USD), `bodega_dollar_loss`, `excess_tacos_equiv` (`cookedVarianceOz / getProteinScoopSpec(proteinKey).tacoOz`)
 *     y marca tramos cortos (`span_days < 5`) con nota de WIP de bolsas cerradas en cámara fría (`wip_cooler_note`).
 * - **Insumos No Cárnicos Observables en POS**:
 *   * Lee consumo teórico real en `(t0, t1]` desde `inventory_usage_log` (paginado), normalizando `Papelito Para Torta` (contado en piezas contra caja de `60`)
 *     a unidades de compra (`quantity_per_unit`), y excluyendo los 19 insumos de autoservicio/salsabar libre (`isHistoricalMassBalanceItem`) que no tienen botón POS por refill.
 *   * Cero `theoPer1k` sintético: si un insumo no tiene ≥2 conteos físicos válidos (`[t0, t1]`), se reporta honestamente como `status: 'unmeasured'`.
 * - **Contexto Suplementario de Sobrante Cocido**:
 *   * Lee `assistant_checklists` (`checklist_type = 'sobrante'`), interpretando claves bilingües ES/EN en `answers`.
 *
 * @dataFlow
 * - `verifyStaffAuth` -> `stores`, `inventory_items`, `sales_daily_cache`, `inventory_counts` (paginado),
 *   `inventory_orders` + `inventory_order_lines` (paginado), `meat_consumption_history` (paginado),
 *   `inventory_usage_log` (paginado), `assistant_checklists` -> Matriz AvT + `asadaSpotlight` -> `/admin/food-cost/varianza`.
 *
 * @notes
 * - [2026-11-23] Reconstrucción integral: eliminada consulta rota a `food_cost_daily_cache.details` y erradicados benchmarks `theoPer1k`;
 *   implementada Ley Telescópica `[t0, t1)` por tienda, normalización `MEAT_DEFAULT_BAG_LBS` + corte `2026-07-24` y paginación anti-1,000 filas.
 * - [2026-11-25] Calibraciones confirmadas por Carlos: `251W Cheesecake` y `253W Whole Cheese Cake` marcados como
 *   proveedor externo directo (`bodegaRatio = 1.0`, sin descuento `0.90x` de Bodega), y `029W Queso Tortas/platos/Desayuno`
 *   mantenido en `salsabar_benchmark` (sin doble cobro en Tortas regulares porque el queso va incluido 1:1 en `271W Papelito Para Torta`).
 * - [2026-11-28] Cobertura total de los 51+ productos de Food Cost puro (Orden Diaria + 6 alimentos de Orden Líquidos,
 *   excluyendo estrictamente COGS/empaques Viele, químicos de limpieza, bolsas y uniformes vía `lib/inventory/food-cost-item-scope.ts`):
 *   desbloqueados los ~21 insumos de Aguas Frescas, Salsabar y Granel (`category: 'Salsabar'`, `measurement_mode: 'salsabar_benchmark'`)
 *   contra su mediana histórica causal `weekday/weekend` sin fuga del futuro, y agregado `qboFoodCostBridge` (Puente Conciliatorio
 *   Teórico POS + Aguas/Salsabar + Varianza Física + Δ Cámara Fría vs. Facturado Bodega QBO).
 * - [2026-12-02] Remediación integral Oleadas 0–2:
 *   1) RBAC unificado vía `tvf-access-scope.ts` (`ALLOWED_FOOD_COST_OPERATIONAL_ROLES`, alias ES `gerente`/`general_manager`/
 *      `administrador`/`contador`, aislamiento estricto por zona para `supervisor` y tienda para `manager` en todas las consultas y caché).
 *   2) Corrección Stage B fallback: 5.º parámetro `catItem.unit_measure` en `calculateInventoryUsage`, `hasModifierWaxCogs` real,
 *      inclusión de modificadores (sin tope `qtySold` y excluyendo empaque de sub-tacos), respeto a `coreHandledItemIds` /
 *      `step18ProcessedKeys`, y precios históricos desde `inventory_price_history` en rangos cerrados.
 *   3) Uso de `resolveCachedFoodCostDollars` + `isInvalidFoodCostCacheRow` en `food_cost_daily_cache` y propagación de zona/cobertura a `cogsBridge`.
 * - [2026-12-14] Pasado el 6.º parámetro `inventoryItemId` (`String(catItem.id)`, `String(modItem.id)`, `String(waxCat.id)`)
 *   a `calculateInventoryUsage(...)` en Stage B fallback para evitar doble división `/ 60` en `271W Papelito Para Torta`,
 *   alineación Stage A de GUIDs de sub-tacos en `Taco Plate` y modificadores (`Con Lechuga (In Store)` `c347ef71...`),
 *   y corte de `inventory_price_history` alineado al cierre real del día laboral (`endDate + 1 05:59:59 LA`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
  ACTIVE_PROTEIN_IDS,
  MEAT_COOKING_YIELDS,
  MEAT_DEFAULT_BAG_LBS,
  type ActiveProteinKey,
} from '@/lib/inventory/meat-allocation'
import { getProteinScoopSpec } from '@/lib/inventory/scoop-weights'
import {
  calculateCausalMassBalanceFromSeries,
  computeRobustMedian,
  isSeasonalBeverageMassBalanceItem,
  type HistoricalCountPoint,
  type HistoricalDailySalesPoint,
  type HistoricalOrderArrivalPoint,
} from '@/lib/inventory/historical-mass-balance'
import {
  applyBurritoCutInHalfFoilReduction,
  computeBurritoCutInHalfContext,
  getBurritoCutInHalfWaxQtyPerUnit,
  resolveCogsTypeForDiningOption,
  resolvePackagingChannel,
  WAX_EL1254_ITEM_ID,
} from '@/lib/inventory/recipe-channels'
import {
  isPartyTrayMenuItem,
  PARTY_TRAY_EMPTY_GALLON_ITEM_ID,
} from '@/lib/inventory/party-tray-guidelines'
import {
  ALLOWED_FOOD_COST_OPERATIONAL_ROLES,
  loadTvfUserAccessFromDb,
  resolveRequestedTvfStoreParam,
  type TvfAccessScope,
} from '@/lib/inventory/tvf-access-scope'
import { computeCogsReconciliationBridge, type CogsReconciliationBridge } from '@/lib/inventory/cogs-reconciliation-bridge'
import {
  computeNormalizedFoodLineStoreUsd,
  isFoodOrderLineForBridge,
  isNonFoodCogsOrSupplyItem,
  isPureFoodMassBalanceItem,
} from '@/lib/inventory/food-cost-item-scope'
import { EXTERNAL_TRACK_ONLY_ITEM_IDS } from '@/app/inventory/orders/utils'
import {
  addDaysIso,
  buildLAInstant,
  diffCalendarDays,
  FOOD_COST_MAX_RANGE_ALL_STORES_DAYS,
  FOOD_COST_MAX_RANGE_SINGLE_STORE_DAYS,
  getBusinessDateLA,
  isInvalidFoodCostCacheRow,
  isValidIsoDate,
  resolveCachedFoodCostDollars,
  validateDateRangeWithinMaxDays,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  evaluatePmixItemsForProtein,
  loadToastMeatContext,
} from '@/lib/inventory/toast-meat-sold-resolver'
import {
  buildStoreItemDateNetTransferMap,
  fetchConfirmedStoreTransfers,
} from '@/lib/inventory/store-transfers'
import {
  PMIX_SAFE_CHUNK_ROWS,
  isPmixCacheRowFinalized,
  readPmixDailyCacheChunked,
} from '@/lib/inventory/pmix-cache-reader'
import {
  calculateDailyOrderConsumption,
  type RawToastTicket,
} from '@/lib/inventory/daily-order-consumption-engine'
import {
  calculateInventoryUsage,
  calculateRawUsage,
} from '@/lib/inventory/conversions'
import type { ProductMixItem } from '@/lib/toast-pmix'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const SUB_TACO_MOD_GUIDS = new Set<string>([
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

const varianceAvtInFlight = new Map<string, Promise<{ status: number; body: any }>>()
const varianceAvtClosedCache = new Map<string, { expiresAt: number; body: any }>()
const VARIANCE_AVT_CLOSED_TTL_MS = 60 * 1000
const VARIANCE_AVT_MAX_CACHE = 16

function setVarianceAvtCacheBounded(key: string, body: any) {
  if (varianceAvtClosedCache.size >= VARIANCE_AVT_MAX_CACHE) {
    const firstKey = varianceAvtClosedCache.keys().next().value
    if (firstKey !== undefined) varianceAvtClosedCache.delete(firstKey)
  }
  varianceAvtClosedCache.set(key, { expiresAt: Date.now() + VARIANCE_AVT_CLOSED_TTL_MS, body })
}

const PAPELITO_ITEM_ID = 'fb83420e-8c32-4e85-a29d-e74de2055807'
// Confirmado por Carlos: Cheesecake (251W) y Whole Cheese Cake (253W) son proveedor externo directo (bodegaRatio = 1.0)
const EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS = new Set<string>([
  '8ba55664-5ca9-4886-8ac8-acf1fd070713', // 251W Cheesecake
  'df79c42c-7219-4563-8501-6acc1116238f', // 251W Cheese cake
  '2e53d7a5-67ff-4247-83cf-1d976650a9bf', // 253W Whole Cheese Cake
])
const BAG_CUTOVER_DATE = '2026-07-24'

const PROTEIN_ID_TO_KEY = new Map<string, ActiveProteinKey>(
  (Object.entries(ACTIVE_PROTEIN_IDS) as Array<[ActiveProteinKey, string]>).map(([k, id]) => [id, k])
)

const HISTORY_MEAT_TYPE_TO_KEY: Record<string, ActiveProteinKey> = {
  ASADA: 'asada',
  PASTOR: 'pastor',
  POLLO: 'pollo',
  CABEZA: 'cabeza',
  LENGUA: 'lengua',
  CHORIZO: 'chorizo',
  CARNITAS: 'carnitas',
  BUCHE: 'buche',
}

/**
 * Proporción verificada en QuickBooks Online (`PurchaseCost / UnitPrice`, #39) para calcular el costo real Bodega.
 */
const BODEGA_COST_RATIO_BY_PROTEIN: Record<ActiveProteinKey, number> = {
  asada: 50 / 60,        // $50.00 / $60.00 (10 lb -> $5.00/lb Bodega vs $6.00/lb Tienda)
  pastor: 8.9 / 10.68,   // $8.90 / $10.68 (5 lb -> $1.78/lb Bodega vs $2.136/lb Tienda)
  pollo: 6.5 / 7.5,      // $6.50 / $7.50 (5 lb -> $1.30/lb Bodega vs $1.50/lb Tienda)
  cabeza: 16.6 / 19.92,  // $16.60 / $19.92 (2.5 lb -> $6.64/lb Bodega vs $7.968/lb Tienda)
  lengua: 17.5 / 21.0,   // $17.50 / $21.00 (2.5 lb -> $7.00/lb Bodega vs $8.40/lb Tienda)
  chorizo: 1.295 / 1.554,// $1.295 / $1.554 (8 oz -> $2.59/lb Bodega vs $3.108/lb Tienda)
  carnitas: 1.28 / 1.54, // $1.28 / $1.54 (6 oz -> $3.4133/lb Bodega vs $4.1067/lb Tienda)
  buche: 1.32 / 1.6,     // $1.32 / $1.60 (6 oz -> $3.52/lb Bodega vs $4.2667/lb Tienda)
}

export interface QboFoodCostBridge {
  netSalesUsd: number
  theoreticalPosFoodUsd: number
  theoreticalPosFoodPct: number
  salsabarBulkBaselineUsd: number
  salsabarBulkBaselinePct: number
  salsabarIncrementalUsd: number
  salsabarIncrementalPct: number
  measuredPhysicalFoodStoreUsd: number
  measuredPhysicalFoodBodegaUsd: number
  measuredPhysicalFoodPct: number
  measuredVarianceGrossLossStoreUsd: number
  measuredVarianceNetStoreUsd: number
  measuredVarianceNetBodegaUsd: number
  measuredVarianceNetPct: number
  bodegaFoodBilledStoreUsd: number
  bodegaFoodBilledCostUsd: number
  bodegaFoodBilledPct: number
  bodegaFoodBilledCostPct: number
  coolerInventoryDeltaStoreUsd: number
  impliedConsumedFromBodegaUsd: number
  impliedConsumedFromBodegaPct: number
  dailyOrdersCount: number
  qbInvoicedDailyOrdersCount: number
  qbInvoicedPct: number
  foodLiquidsOrdersCount: number
  measuredFoodItemsCount: number
  meatsMeasuredCount: number
  posFoodMeasuredCount: number
  salsabarMeasuredCount: number
}

export interface AvTItem {
  id: string
  name: string
  category: 'Meat' | 'Salsabar' | 'Dairy' | 'Produce' | 'Grocery' | 'Packaging'
  measurement_mode?: 'pos_recipe' | 'salsabar_benchmark'
  unit_measure: string
  unit_cost: number
  bodega_unit_cost?: number
  actual_qty: number
  theoretical_qty: number
  variance_qty: number
  variance_pct?: number
  waste_qty: number
  unexplained_variance: number
  efficiency_pct: number
  actual_dollar: number
  theoretical_dollar: number
  dollar_loss: number
  bodega_dollar_loss?: number
  status: 'critical' | 'warning' | 'normal' | 'efficient' | 'unmeasured'
  dataSource?: 'real' | 'unmeasured'
  hasRealInventoryData?: boolean
  is_meat?: boolean
  meat_key?: ActiveProteinKey
  bag_weight_lbs?: number
  bag_cost?: number
  actual_bags?: number
  theoretical_bags?: number
  variance_bags?: number
  variance_lbs?: number
  excess_tacos_equiv?: number
  yield_pct?: number
  span_days?: number
  measured_stores_count?: number
  wip_cooler_note?: boolean
  period_anchor_start?: string | null
  period_anchor_end?: string | null
  opening_count_units?: number
  arrived_units?: number
  ending_count_units?: number
  closing_sobrante_cooked_lbs?: number | null
  closing_sobrante_date?: string | null
  closing_sobrante_by?: string | null
}

function round2(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.round(val * 100) / 100
}

function round4(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.round(val * 10000) / 10000
}

export function getHistoricalMeatBagLbs(protein: ActiveProteinKey, dateStr: string): number {
  if (dateStr < BAG_CUTOVER_DATE) {
    if (protein === 'pastor' || protein === 'pollo') return 10
    if (protein === 'cabeza' || protein === 'lengua') return 5
  }
  return MEAT_DEFAULT_BAG_LBS[protein]
}

function classifyInventoryCategory(
  item: { id: string; name: string; unit_type?: string | null; is_bodega?: boolean | null },
  isMeat: boolean
): AvTItem['category'] {
  if (isMeat) return 'Meat'
  if (isPureFoodMassBalanceItem({ id: item.id, name: item.name })) return 'Salsabar'
  const n = String(item.name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

  if (
    /\b(?:container|lid|cup|vaso|plato|plate|fork|tenedor|spoon|cuchara|napkin|servilleta|foil|aluminio|wax\s*paper|bag\s*\d|seal2go|glove|guante|straw|popote|charola|tray|domo|dome|galones\s*vacios)\b/.test(
      n
    )
  ) {
    return 'Packaging'
  }
  if (/\b(?:queso|cheese|crema|cream|milk|leche|butter|mantequilla)\b/.test(n)) {
    return 'Dairy'
  }
  if (/\b(?:aguacate|avocado|cebolla|onion|cilantro|limon|lima|jalapeno|rajas|tomate|produce)\b/.test(n)) {
    return 'Produce'
  }
  if (/\b(?:milanesa|jamon|salchicha)\b/.test(n)) {
    return 'Meat'
  }
  return 'Grocery'
}

function isHumanPhysicalCount(row: {
  counted_by?: string | null
  notes?: string | null
  count_date?: string | null
  quantity_on_hand?: unknown
}): boolean {
  const qty = Number(row.quantity_on_hand)
  if (!Number.isFinite(qty) || qty < 0) return false
  const by = String(row.counted_by || '').trim().toUpperCase()
  if (by === 'AUTO_CYCLE_V2') return false
  const notes = String(row.notes || '').trim()
  if (/auto_cycle/i.test(notes)) return false
  const dateStr = String(row.count_date || '')
  if (!isValidIsoDate(dateStr)) return false
  const dow = new Date(`${dateStr}T12:00:00Z`).getUTCDay()
  // Sábado no tiene cierre físico independiente (Sáb + Dom cierran juntos en Domingo)
  if (dow === 6) return false
  return true
}

function parseSobranteChecklistAnswers(answers: unknown): Partial<Record<ActiveProteinKey | 'arroz' | 'frijol', number>> {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return {}
  const out: Partial<Record<ActiveProteinKey | 'arroz' | 'frijol', number>> = {}

  for (const [rawKey, rawVal] of Object.entries(answers as Record<string, unknown>)) {
    if (rawKey.startsWith('__')) continue
    if (rawVal === null || rawVal === undefined || typeof rawVal === 'object') continue
    const cleaned = String(rawVal).trim().replace(/[^0-9.-]/g, '')
    if (!cleaned) continue
    const num = parseFloat(cleaned)
    if (!Number.isFinite(num) || num < 0) continue

    const k = rawKey
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .trim()

    if (/\bASADA\b/.test(k)) out.asada = (out.asada || 0) + num
    else if (/\bPASTOR\b/.test(k)) out.pastor = (out.pastor || 0) + num
    else if (/\b(?:POLLO|CHICKEN)\b/.test(k)) out.pollo = (out.pollo || 0) + num
    else if (/\b(?:CABEZA|HEAD)\b/.test(k)) out.cabeza = (out.cabeza || 0) + num
    else if (/\b(?:LENGUA|TONGUE)\b/.test(k)) out.lengua = (out.lengua || 0) + num
    else if (/\bCARNITAS\b/.test(k)) out.carnitas = (out.carnitas || 0) + num
    else if (/\bBUCHE\b/.test(k)) out.buche = (out.buche || 0) + num
    else if (/\bCHORIZO\b/.test(k)) out.chorizo = (out.chorizo || 0) + num
    else if (/\b(?:ARROZ|RICE)\b/.test(k)) out.arroz = (out.arroz || 0) + num
    else if (/\b(?:FRIJOL|BEANS)\b/.test(k) && !/\b(?:OLLA|WHOLE|ENTERO)\b/.test(k)) {
      out.frijol = (out.frijol || 0) + num
    }
  }
  return out
}

async function fetchAllRows<T>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const all: T[] = []
  const pageSize = 1000
  for (let offset = 0; offset < 100_000; offset += pageSize) {
    const { data, error } = await buildQuery(offset, offset + pageSize - 1)
    if (error) throw new Error(error.message)
    if (!data || data.length === 0) break
    all.push(...data)
    if (data.length < pageSize) break
  }
  return all
}

/**
 * Resuelve el tramo telescópico `[t0, t1]` (`t0 < t1`) de conteos físicos humanos para una tienda e insumo:
 * - `t1`: último conteo físico humano dentro de `[startDate, endDate]`.
 * - `t0`: conteo de apertura ideal (`startDate - 1`, o viernes `startDate - 2` cuando `startDate` es domingo,
 *   o hasta `startDate - 3` en consultas de 1 solo día); si no existe previo inmediato en rangos multi-día,
 *   usa el primer conteo humano `>= startDate` que sea estrictamente `< t1`.
 */
function resolveTelescopingAnchorPair(
  sortedDates: string[],
  startDate: string,
  endDate: string
): { t0: string; t1: string; spanDays: number } | null {
  const inWindow = sortedDates.filter((d) => d >= startDate && d <= endDate)
  if (inWindow.length === 0) return null
  const t1 = inWindow[inWindow.length - 1]

  const isSingleDayRequest = startDate === endDate
  const startDow = new Date(`${startDate}T12:00:00Z`).getUTCDay()
  const idealMinPreDate = isSingleDayRequest
    ? addDaysIso(startDate, -3)
    : startDow === 1
      ? addDaysIso(startDate, -3) // Lunes permite anclar contra Viernes si no hubo conteo dominical
      : addDaysIso(startDate, -2) // Domingo consolida Sáb+Dom desde Viernes; entre semana cubre puentes de 1 día

  const preCandidates = sortedDates.filter((d) => d >= idealMinPreDate && d < startDate)
  let t0: string | null = null

  if (preCandidates.length > 0) {
    t0 = preCandidates[preCandidates.length - 1]
  } else if (inWindow.length >= 2) {
    t0 = inWindow[0]
  }

  if (!t0 || t0 >= t1) return null
  const spanDays = diffCalendarDays(t0, t1)
  if (spanDays < 1) return null
  return { t0, t1, spanDays }
}

export async function GET(request: NextRequest) {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: [...ALLOWED_FOOD_COST_OPERATIONAL_ROLES],
    allowCron: true,
  })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  try {
    const { searchParams } = new URL(request.url)
    const requestedStoreParam = (searchParams.get('storeId') || 'all').trim()

    const supabase = await getSupabaseAdminClient()
    const { access, activeStores } = await loadTvfUserAccessFromDb(supabase, auth.user ?? null, {
      allowedRoles: ALLOWED_FOOD_COST_OPERATIONAL_ROLES,
      resourceLabel: 'Varianza Real vs. Teórica (AvT)',
    })
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status })
    }

    const storeCheck = resolveRequestedTvfStoreParam({
      rawStoreId: requestedStoreParam,
      accessScope: access.accessScope,
      allowedStoreIds: access.allowedStoreIds,
      activeStores,
    })
    if (!storeCheck.ok) {
      return NextResponse.json({ error: storeCheck.error }, { status: storeCheck.status })
    }
    const storeId = storeCheck.resolvedRawStoreId

    const todayLA = getBusinessDateLA()
    const defaultEnd = addDaysIso(todayLA, -1)
    const defaultStart = addDaysIso(defaultEnd, -6)

    const startDate = (searchParams.get('startDate') || defaultStart).trim()
    const endDate = (searchParams.get('endDate') || defaultEnd).trim()
    const categoryFilter = (searchParams.get('category') || 'all').trim()

    const maxAllowedDays =
      storeId.toLowerCase() === 'all' ? FOOD_COST_MAX_RANGE_ALL_STORES_DAYS : FOOD_COST_MAX_RANGE_SINGLE_STORE_DAYS
    const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, maxAllowedDays)
    if (!rangeCheck.ok) {
      return NextResponse.json({ error: rangeCheck.error }, { status: 400 })
    }

    const isClosedWindow = endDate < todayLA
    const cacheKey = `${access.cacheScopeKey}|${storeId.toLowerCase()}|${startDate}|${endDate}|${categoryFilter}`
    if (isClosedWindow) {
      const hit = varianceAvtClosedCache.get(cacheKey)
      if (hit && hit.expiresAt > Date.now()) {
        return NextResponse.json(hit.body, {
          headers: { 'Cache-Control': 'private, max-age=60' },
        })
      }
    }
    const existingInFlight = varianceAvtInFlight.get(cacheKey)
    if (existingInFlight) {
      const shared = await existingInFlight
      return NextResponse.json(shared.body, {
        status: shared.status,
        headers: { 'Cache-Control': isClosedWindow && shared.status === 200 ? 'private, max-age=60' : 'no-store, no-cache, must-revalidate' },
      })
    }

    const workPromise = computeVarianceAvtPayload({
      storeId,
      startDate,
      endDate,
      categoryFilter,
      todayLA,
      accessScope: access.accessScope,
      allowedStoreIds: access.allowedStoreIds,
    })
    varianceAvtInFlight.set(cacheKey, workPromise)
    let result: { status: number; body: any }
    try {
      result = await workPromise
      if (isClosedWindow && result.status === 200) {
        setVarianceAvtCacheBounded(cacheKey, result.body)
      }
    } finally {
      if (varianceAvtInFlight.get(cacheKey) === workPromise) {
        varianceAvtInFlight.delete(cacheKey)
      }
    }

    return NextResponse.json(result.body, {
      status: result.status,
      headers: {
        'Cache-Control': isClosedWindow && result.status === 200 ? 'private, max-age=60' : 'no-store, no-cache, must-revalidate',
      },
    })
  } catch (err: any) {
    console.error('Error in GET /api/food-cost/variance-avt:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

async function computeVarianceAvtPayload(params: {
  storeId: string
  startDate: string
  endDate: string
  categoryFilter: string
  todayLA: string
  accessScope: TvfAccessScope
  allowedStoreIds?: number[]
}): Promise<{ status: number; body: any }> {
    const { storeId, startDate, endDate, categoryFilter, todayLA, accessScope, allowedStoreIds } = params
    const supabase = await getSupabaseAdminClient()

    // 1. Resolver sucursales activas (ID numérico + external_id GUID de Toast) acotadas por RBAC (chain/zone/store)
    const { data: storesData, error: storesErr } = await supabase
      .from('stores')
      .select('id, name, code, external_id, is_active')
      .eq('is_active', true)
      .order('id', { ascending: true })

    if (storesErr) throw new Error(storesErr.message)

    const allowedStoreIdSet =
      Array.isArray(allowedStoreIds) && allowedStoreIds.length > 0 ? new Set<number>(allowedStoreIds) : null

    const storeByNumericId = new Map<number, { id: number; name: string; external_id: string | null }>()
    const storeByGuid = new Map<string, { id: number; name: string; external_id: string | null }>()

    for (const s of storesData || []) {
      const numId = Number(s.id)
      const row = { id: numId, name: String(s.name || `#${numId}`), external_id: s.external_id || null }
      storeByNumericId.set(numId, row)
      if (row.external_id) storeByGuid.set(row.external_id, row)
    }

    const scopedStoresList = Array.from(storeByNumericId.values()).filter((s) =>
      allowedStoreIdSet ? allowedStoreIdSet.has(s.id) : true
    )

    let targetStores = scopedStoresList
    if (storeId.toLowerCase() !== 'all') {
      const single = /^\d+$/.test(storeId)
        ? storeByNumericId.get(Number(storeId))
        : storeByGuid.get(storeId) ||
          Array.from(storeByNumericId.values()).find(
            (x) => Boolean(x.external_id) && x.external_id!.toLowerCase() === storeId.toLowerCase()
          )
      if (!single) {
        return { status: 404, body: { error: 'Sucursal no encontrada.' } }
      }
      if (allowedStoreIdSet && !allowedStoreIdSet.has(single.id)) {
        return { status: 403, body: { error: 'Acceso denegado: No tienes permisos sobre la sucursal solicitada.' } }
      }
      targetStores = [single]
    }

    const targetNumericIds = targetStores.map((s) => s.id)
    const targetNumericIdSet = new Set<number>(targetNumericIds)
    const targetGuids = targetStores.map((s) => s.external_id).filter((g): g is string => Boolean(g))
    const isRestrictedStoreScope =
      storeId.toLowerCase() !== 'all' || Boolean(allowedStoreIdSet && allowedStoreIdSet.size > 0)

    // 2. Catálogo de inventario completo (paginado) + mapeo de proveedores externos + precios históricos + ventas netas y caché Food Cost (concurrencia <= 2)
    const [rawItemsBase, supplierMappingRows] = await Promise.all([
      fetchAllRows<any>((from, to) =>
        supabase
          .from('inventory_items')
          .select('id, name, sku, unit_type, purchase_unit_cost, quantity_per_unit, unit_measure, is_bodega, yield_percent')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllRows<any>((from, to) =>
        supabase
          .from('supplier_item_mappings')
          .select('master_item_id')
          .not('master_item_id', 'is', null)
          .order('master_item_id', { ascending: true })
          .range(from, to)
      ).catch(() => []),
    ])

    // Aplicar precios históricos vigentes al cierre `endDate` cuando el rango está cerrado (`endDate < todayLA`)
    let rawItems = rawItemsBase
    if (endDate < todayLA) {
      const priceHistoryRows = await fetchAllRows<any>((from, to) =>
        supabase
          .from('inventory_price_history')
          .select('id, inventory_item_id, purchase_unit_cost, quantity_per_unit, effective_date')
          .order('effective_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      ).catch(() => [])
      if (priceHistoryRows.length > 0) {
        const endWindowInstantMs = buildLAInstant(addDaysIso(endDate, 1), 5, 59).getTime() + 59_999
        const latestHistByItemId = new Map<string, { cost: number; qpu: number }>()
        for (const ph of priceHistoryRows) {
          const iid = String(ph.inventory_item_id || '')
          const effMs = Date.parse(String(ph.effective_date || ''))
          const cost = Number(ph.purchase_unit_cost || 0)
          const qpu = Number(ph.quantity_per_unit || 0)
          if (!iid || !Number.isFinite(effMs) || effMs > endWindowInstantMs || cost <= 0) continue
          latestHistByItemId.set(iid, { cost, qpu })
        }
        if (latestHistByItemId.size > 0) {
          rawItems = rawItemsBase.map((it: any) => {
            const hist = latestHistByItemId.get(String(it.id))
            if (!hist) return it
            return {
              ...it,
              purchase_unit_cost: hist.cost,
              quantity_per_unit: hist.qpu > 0 ? hist.qpu : it.quantity_per_unit,
            }
          })
        }
      }
    }

    let fcCacheLoaded = true
    const [salesRows, fcCacheRows] = await Promise.all([
      fetchAllRows<any>((from, to) => {
        let q = supabase
          .from('sales_daily_cache')
          .select('id, net_sales, store_id, business_date')
          .gte('business_date', startDate)
          .lte('business_date', endDate)
          .order('id', { ascending: true })
          .range(from, to)
        if (isRestrictedStoreScope && targetGuids.length > 0) {
          q = q.in('store_id', targetGuids)
        }
        return q
      }),
      fetchAllRows<any>((from, to) => {
        let q = supabase
          .from('food_cost_daily_cache')
          .select('id, store_id, business_date, food_cost, total_cost, packaging_cost, net_sales')
          .gte('business_date', startDate)
          .lte('business_date', endDate)
          .order('id', { ascending: true })
          .range(from, to)
        if (isRestrictedStoreScope && targetGuids.length > 0) {
          q = q.in('store_id', targetGuids)
        }
        return q
      }).catch(() => {
        fcCacheLoaded = false
        return []
      }),
    ])

    const externalSupplierIds = new Set<string>([
      ...(supplierMappingRows || [])
        .map((r: any) => String(r?.master_item_id || ''))
        .filter(Boolean),
      ...EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS,
    ])

    const totalNetSales = round2(
      salesRows.reduce((sum, r) => sum + Math.max(0, Number(r.net_sales || 0)), 0)
    )

    // 3. Conteos físicos humanos con ventana de anclaje previo [startDate - 4, endDate]
    const anchorLookbackStart = addDaysIso(startDate, -4)
    const possibleCountStoreTokens = Array.from(
      new Set([
        ...targetNumericIds.map(String),
        ...targetGuids,
      ])
    )

    const rawCounts = await fetchAllRows<any>((from, to) => {
      let q = supabase
        .from('inventory_counts')
        .select('id, store_id, inventory_item_id, count_date, quantity_on_hand, counted_by, notes')
        .or('counted_by.is.null,counted_by.neq.AUTO_CYCLE_V2')
        .gte('count_date', anchorLookbackStart)
        .lte('count_date', endDate)
        .order('count_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
      if (isRestrictedStoreScope && possibleCountStoreTokens.length > 0) {
        q = q.in('store_id', possibleCountStoreTokens)
      }
      return q
    })

    // Agrupar conteos físicos humanos válidos por (numericStoreId, itemId, countDate)
    const humanCountsByStoreItem = new Map<string, Map<string, number>>()
    for (const c of rawCounts) {
      if (!isHumanPhysicalCount(c)) continue
      const rawStoreStr = String(c.store_id || '').trim()
      const resolvedStoreId = /^\d+$/.test(rawStoreStr)
        ? Number(rawStoreStr)
        : storeByGuid.get(rawStoreStr)?.id ?? null
      if (resolvedStoreId === null || !targetNumericIdSet.has(resolvedStoreId)) continue

      const itemId = String(c.inventory_item_id || '')
      if (!itemId) continue
      const key = `${resolvedStoreId}::${itemId}`
      let dateMap = humanCountsByStoreItem.get(key)
      if (!dateMap) {
        dateMap = new Map<string, number>()
        humanCountsByStoreItem.set(key, dateMap)
      }
      dateMap.set(String(c.count_date), Number(c.quantity_on_hand))
    }

    // Resolver todos los tramos telescópicos medibles [t0, t1]
    interface StoreItemSpan {
      storeId: number
      itemId: string
      t0: string
      t1: string
      spanDays: number
      countT0: number
      countT1: number
    }

    const spansByItem = new Map<string, StoreItemSpan[]>()
    let globalMinT0 = startDate
    let globalMaxT1 = endDate

    for (const [compositeKey, dateMap] of humanCountsByStoreItem.entries()) {
      const [sIdStr, itemId] = compositeKey.split('::')
      const numStoreId = Number(sIdStr)
      const sortedDates = Array.from(dateMap.keys()).sort()
      const pair = resolveTelescopingAnchorPair(sortedDates, startDate, endDate)
      if (!pair) continue

      if (pair.t0 < globalMinT0) globalMinT0 = pair.t0
      if (pair.t1 > globalMaxT1) globalMaxT1 = pair.t1

      const arr = spansByItem.get(itemId) || []
      arr.push({
        storeId: numStoreId,
        itemId,
        t0: pair.t0,
        t1: pair.t1,
        spanDays: pair.spanDays,
        countT0: dateMap.get(pair.t0) || 0,
        countT1: dateMap.get(pair.t1) || 0,
      })
      spansByItem.set(itemId, arr)
    }

    const minTheoDate = addDaysIso(globalMinT0, 1) < startDate ? addDaysIso(globalMinT0, 1) : startDate

    // 4. Cargar únicamente lo que exige `categoryFilter`:
    //    - Si `categoryFilter` excluye Carnes, omitir completamente `loadToastMeatContext` (0 lecturas de `pmix_daily_cache`!).
    //    - Si `categoryFilter === 'Meat'`, omitir completamente `inventory_usage_log`.
    const needsMeats = categoryFilter === 'all' || categoryFilter === 'Meat'
    const needsNonMeatUsage = categoryFilter !== 'Meat' && categoryFilter !== 'Salsabar'
    const needsSalsabar = categoryFilter === 'all' || categoryFilter === 'Salsabar'

    const toastMeatCtx = needsMeats
      ? await loadToastMeatContext({
          storeNumericIds: targetNumericIds,
          minDate: minTheoDate,
          maxDate: endDate,
          reconcileQbInvoices: true,
        })
      : null

    // Batch 1 & Batch 2 sequentially (concurrency <= 2 per server-db-protection.md)
    const [orderLineRows, usageLogRows] = await Promise.all([
      fetchAllRows<any>((from, to) => {
        let q = supabase
          .from('inventory_order_lines')
          .select(
            'id, inventory_item_id, final_qty, adjusted_qty, calculated_qty, inventory_orders!inner(id, store_id, order_date, status, order_type, qb_invoice_id)'
          )
          .in('inventory_orders.status', ['sent', 'received'])
          .in('inventory_orders.order_type', ['daily', 'liquids'])
          .gte('inventory_orders.order_date', globalMinT0)
          .lte('inventory_orders.order_date', endDate)
          .order('id', { ascending: true })
          .range(from, to)
        if (isRestrictedStoreScope) {
          q = q.in('inventory_orders.store_id', targetNumericIds)
        }
        return q
      }),
      needsNonMeatUsage
        ? fetchAllRows<any>((from, to) => {
            let q = supabase
              .from('inventory_usage_log')
              .select('id, store_id, business_date, inventory_item_id, theoretical_usage')
              .gte('business_date', minTheoDate)
              .lte('business_date', endDate)
              .order('id', { ascending: true })
              .range(from, to)
            if (isRestrictedStoreScope) {
              q = q.in('store_id', targetNumericIds.map(String))
            }
            return q
          })
        : Promise.resolve([]),
    ])

    const [sobranteRows, confirmedTransfers] = await Promise.all([
      needsMeats
        ? fetchAllRows<any>((from, to) => {
            let q = supabase
              .from('assistant_checklists')
              .select('id, store_id, checklist_date, shift, user_name, answers, created_at')
              .eq('checklist_type', 'sobrante')
              .gte('checklist_date', startDate)
              .lte('checklist_date', endDate)
              .order('checklist_date', { ascending: true })
              .order('id', { ascending: true })
              .range(from, to)
            if (isRestrictedStoreScope) {
              q = q.in('store_id', targetNumericIds)
            }
            return q
          })
        : Promise.resolve([]),
      fetchConfirmedStoreTransfers({
        supabase,
        storeIds: targetNumericIds,
        minDate: addDaysIso(globalMinT0, 1),
        maxDate: globalMaxT1,
      }).catch((err) => {
        console.warn('[VarianceAvT] Error leyendo inventory_store_transfers:', err)
        return []
      }),
    ])
    const transferNetMap = buildStoreItemDateNetTransferMap(confirmedTransfers, targetNumericIdSet)

    // Indexar llegadas por (storeId, itemId, orderDate)
    const arrivalsByStoreItemDate = new Map<string, Map<string, number>>()
    for (const ln of orderLineRows) {
      const ord = Array.isArray(ln.inventory_orders) ? ln.inventory_orders[0] : ln.inventory_orders
      if (!ord) continue
      const sId = Number(ord.store_id)
      if (!targetNumericIdSet.has(sId)) continue
      const itemId = String(ln.inventory_item_id || '')
      if (!itemId || EXTERNAL_TRACK_ONLY_ITEM_IDS.has(itemId)) continue
      if (PROTEIN_ID_TO_KEY.has(itemId) && ord.order_type && ord.order_type !== 'daily') continue
      const orderDate = String(ord.order_date || '')
      if (!orderDate) continue
      const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
      if (!Number.isFinite(qty) || qty <= 0) continue

      const key = `${sId}::${itemId}`
      let dMap = arrivalsByStoreItemDate.get(key)
      if (!dMap) {
        dMap = new Map<string, number>()
        arrivalsByStoreItemDate.set(key, dMap)
      }
      dMap.set(orderDate, (dMap.get(orderDate) || 0) + qty)
    }

    // Indexar consumo teórico exacto Toast POS (PMIX con bundleModifiers: true) de las 8 carnes por (storeId, proteinKey, businessDate) en libras crudas
    const meatTheoByStoreKeyDate = new Map<string, Map<string, number>>()
    if (toastMeatCtx) {
      for (const [proteinKey, proteinItemId] of Object.entries(ACTIVE_PROTEIN_IDS) as Array<[ActiveProteinKey, string]>) {
        const catItem = toastMeatCtx.inventoryById.get(proteinItemId)
        const yieldPct = Number(catItem?.yield_percent || MEAT_COOKING_YIELDS[proteinKey] * 100 || 100)
        for (const s of toastMeatCtx.stores) {
          if (!targetNumericIdSet.has(s.id)) continue
          const dMap = new Map<string, number>()
          for (let d = minTheoDate; d <= endDate; d = addDaysIso(d, 1)) {
            const pmixItems = toastMeatCtx.pmixByStoreDate.get(`${s.external_id}::${d}`) || []
            if (pmixItems.length === 0) continue
            const dayUsage = evaluatePmixItemsForProtein({
              pmixItems,
              inventoryItemId: proteinItemId,
              proteinKey,
              yieldPercent: yieldPct,
              costPerRawLbStore: 0,
              costPerRawLbBodega: 0,
              ctx: toastMeatCtx,
            })
            if (dayUsage.rawLbs > 0) {
              dMap.set(d, dayUsage.rawLbs)
            }
          }
          meatTheoByStoreKeyDate.set(`${s.id}::${proteinKey}`, dMap)
        }
      }
    }

    // Indexar consumo teórico POS no cárnico por (storeId, itemId, businessDate)
    const usageTheoByStoreItemDate = new Map<string, Map<string, number>>()
    const loggedNonMeatStoreDates = new Set<string>()
    for (const u of usageLogRows) {
      const rawS = String(u.store_id || '').trim()
      const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeByGuid.get(rawS)?.id ?? null
      if (sId === null || !targetNumericIdSet.has(sId)) continue
      const itemId = String(u.inventory_item_id || '')
      if (!itemId || PROTEIN_ID_TO_KEY.has(itemId)) continue
      const bDate = String(u.business_date || '')
      const theo = Number(u.theoretical_usage || 0)
      if (!bDate) continue
      loggedNonMeatStoreDates.add(`${sId}::${bDate}`)
      if (!Number.isFinite(theo) || theo <= 0) continue

      const key = `${sId}::${itemId}`
      let dMap = usageTheoByStoreItemDate.get(key)
      if (!dMap) {
        dMap = new Map<string, number>()
        usageTheoByStoreItemDate.set(key, dMap)
      }
      dMap.set(bDate, (dMap.get(bDate) || 0) + theo)
    }

    // Respaldo exacto desde `pmix_daily_cache` (`readPmixDailyCacheChunked` chunkRows: 15 + `calculateDailyOrderConsumption`)
    // para cualquier fecha cerrada en `[minTheoDate, endDate]` ausente en `inventory_usage_log`
    if (needsNonMeatUsage) {
      const missingPairs: Array<{ storeId: number; externalId: string; date: string }> = []
      const closedTheoMax = endDate < todayLA ? endDate : addDaysIso(todayLA, -1)
      for (const s of targetStores) {
        if (!s.external_id) continue
        for (let d = minTheoDate; d <= closedTheoMax; d = addDaysIso(d, 1)) {
          if (!loggedNonMeatStoreDates.has(`${s.id}::${d}`)) {
            missingPairs.push({ storeId: s.id, externalId: s.external_id, date: d })
          }
        }
      }

      if (missingPairs.length > 0) {
        let pmixSourceMap: Map<string, ProductMixItem[]>
        let recipesList: any[]
        let menuNameByGuid: Map<string, string>

        if (toastMeatCtx) {
          pmixSourceMap = toastMeatCtx.pmixByStoreDate
          recipesList = toastMeatCtx.recipesData
          menuNameByGuid = toastMeatCtx.toastNameByGuid
        } else {
          pmixSourceMap = new Map<string, ProductMixItem[]>()
          const uniqueMissingGuids = Array.from(new Set(missingPairs.map((p) => p.externalId)))
          let minMissDate = missingPairs[0].date
          let maxMissDate = missingPairs[0].date
          for (const mp of missingPairs) {
            if (mp.date < minMissDate) minMissDate = mp.date
            if (mp.date > maxMissDate) maxMissDate = mp.date
          }
          const [fetchedRecipes, fetchedMenuItems] = await Promise.all([
            fetchAllRows<any>((from, to) =>
              supabase
                .from('recipes')
                .select('id, toast_menu_item_guid, inventory_item_id, quantity, unit, type')
                .order('id', { ascending: true })
                .range(from, to)
            ),
            fetchAllRows<any>((from, to) =>
              supabase
                .from('toast_menu_items')
                .select('guid, name')
                .order('guid', { ascending: true })
                .range(from, to)
            ),
          ])
          recipesList = fetchedRecipes
          menuNameByGuid = new Map<string, string>()
          for (const m of fetchedMenuItems) {
            if (m.guid) menuNameByGuid.set(String(m.guid), String(m.name || ''))
          }
          await readPmixDailyCacheChunked(supabase, {
            storeGuids: uniqueMissingGuids,
            startDate: minMissDate,
            endDate: maxMissDate,
            includeUpdatedAt: true,
            chunkRows: PMIX_SAFE_CHUNK_ROWS,
            onChunk: (chunk) => {
              for (const row of chunk) {
                const guid = String(row.store_id || '')
                const bDate = String(row.business_date || '')
                if (!guid || !bDate || bDate >= todayLA) continue
                if (!Array.isArray(row.items) || row.items.length === 0) continue
                if (!isPmixCacheRowFinalized(bDate, row.updated_at, todayLA)) continue
                pmixSourceMap.set(`${guid}::${bDate}`, row.items as ProductMixItem[])
              }
            },
          })
        }

        const itemsByIdMap = new Map<string, any>(rawItems.map((it: any) => [String(it.id), it]))
        const recipesByMenuGuid = new Map<string, any[]>()
        for (const r of recipesList) {
          if (!r.toast_menu_item_guid) continue
          const arr = recipesByMenuGuid.get(String(r.toast_menu_item_guid)) || []
          arr.push(r)
          recipesByMenuGuid.set(String(r.toast_menu_item_guid), arr)
        }
        const normMod = (txt: string) =>
          String(txt || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .trim()

        for (const mp of missingPairs) {
          const pmixItems = pmixSourceMap.get(`${mp.externalId}::${mp.date}`) || []
          if (pmixItems.length === 0) continue

          const channelGroups = new Map<string, ProductMixItem[]>()
          for (const p of pmixItems) {
            if ((Number(p.quantity) || 0) <= 0) continue
            const ch = p.group_name && p.group_name !== 'Uncategorized' ? p.group_name : 'To Go'
            const list = channelGroups.get(ch) || []
            list.push(p)
            channelGroups.set(ch, list)
          }

          const synthesizedTickets: RawToastTicket[] = []
          let channelIdx = 0
          for (const [diningOptionName, channelItems] of channelGroups.entries()) {
            channelIdx++
            synthesizedTickets.push({
              orderGuid: `pmix-avt-${mp.date}-${channelIdx}`,
              businessDate: mp.date,
              diningOptionName,
              deliveryService: /uber|doordash|grubhub|postmates/i.test(diningOptionName)
                ? diningOptionName
                : undefined,
              selections: channelItems.map((p) => {
                const sQty = Number(p.quantity) || 1
                const modGuidCounts = new Map<string, number>()
                for (const g of p.modifier_guids || []) {
                  if (g) modGuidCounts.set(g, (modGuidCounts.get(g) || 0) + 1)
                }
                const resolvedMods: { guid?: string; name: string; quantity: number }[] = []
                const resolvedNormSet = new Set<string>()
                const baseMenuName = menuNameByGuid.get(p.guid)
                const baseNorm = baseMenuName ? normMod(baseMenuName) : ''

                const parenTokenCounts = new Map<string, { raw: string; count: number }>()
                const cleanForParen = String(p.name || '').replace(/\(\s*in\s+store\s*\)/gi, '')
                for (const m of cleanForParen.matchAll(/\(([^)]+)\)/g)) {
                  const groupContent = m[1].trim()
                  if (baseNorm && baseNorm.includes(normMod(`(${groupContent})`))) continue
                  for (const rawTok of groupContent.split(',')) {
                    const tok = rawTok.trim()
                    const tokNorm = normMod(tok)
                    if (!tok || !tokNorm || tokNorm === 'in store' || /^\d+\s*-\s*\d+\s*people$/.test(tokNorm)) {
                      continue
                    }
                    const prev = parenTokenCounts.get(tokNorm) || { raw: tok, count: 0 }
                    prev.count += 1
                    parenTokenCounts.set(tokNorm, prev)
                  }
                }

                const isTacoPlateSel =
                  p.guid === 'e5bb7d3e-2a4c-4293-86a8-6b2ccae940ad' ||
                  /\b(?:taco\s*plates?|plates?\s*of\s*tacos?|platos?\s*de\s*tacos?)\b/i.test(
                    String(baseMenuName || p.name || '')
                  )
                const isSubTacoToken = (txtNorm: string) =>
                  /taco\s+(?:asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche|vegetar|veggie|vegie|tripa)/.test(
                    txtNorm
                  )
                const modGuidTacoEntries: Array<{ guid: string; name: string; norm: string; count: number }> = []
                const modGuidCandidatesByNorm = new Map<
                  string,
                  Array<{ guid: string; name: string; count: number }>
                >()
                for (const [guid, count] of modGuidCounts.entries()) {
                  const modName = menuNameByGuid.get(guid)
                  if (!modName) continue
                  const stripped = modName.replace(/\(\s*in\s+store\s*\)/gi, '').trim()
                  const cleanMod = normMod(stripped)
                  const arr = modGuidCandidatesByNorm.get(cleanMod) || []
                  arr.push({ guid, name: modName, count })
                  modGuidCandidatesByNorm.set(cleanMod, arr)
                  if (isTacoPlateSel && (SUB_TACO_MOD_GUIDS.has(guid) || isSubTacoToken(cleanMod))) {
                    modGuidTacoEntries.push({ guid, name: stripped, norm: cleanMod, count })
                  }
                }
                const modGuidTacoSum = modGuidTacoEntries.reduce((sum, e) => sum + e.count, 0)
                const useModGuidsForTacoPlate =
                  isTacoPlateSel && modGuidTacoEntries.length > 0 && modGuidTacoSum > 0
                if (useModGuidsForTacoPlate) {
                  const scaleToExact3 =
                    Math.abs(modGuidTacoSum - 3 * sQty) < 1e-9 || Math.abs(modGuidTacoSum - 3) < 1e-9
                      ? 1
                      : (3 * sQty) / modGuidTacoSum
                  for (const entry of modGuidTacoEntries) {
                    resolvedMods.push({
                      guid: entry.guid,
                      name: entry.name,
                      quantity: entry.count * scaleToExact3,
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
                    resolvedMods.push({
                      guid: guidMatches[0].guid,
                      name: guidMatches[0].name,
                      quantity: guidMatches[0].count,
                    })
                  } else {
                    resolvedMods.push({ name: raw, quantity: count * sQty })
                  }
                  resolvedNormSet.add(tokNorm)
                }
                if (isTacoPlateSel && !useModGuidsForTacoPlate && parenTacoEntries.length > 0) {
                  const parenTacoSum = parenTacoEntries.reduce((sum, [, info]) => sum + info.count, 0)
                  const scaleParen = parenTacoSum > 0 ? (3 * sQty) / parenTacoSum : sQty
                  for (const [tokNorm, { raw, count }] of parenTacoEntries) {
                    resolvedMods.push({ name: raw, quantity: count * scaleParen })
                    resolvedNormSet.add(tokNorm)
                  }
                }

                for (const [guid, count] of modGuidCounts.entries()) {
                  const modName = menuNameByGuid.get(guid)
                  if (modName) {
                    const cleanMod = normMod(modName.replace(/\(\s*in\s+store\s*\)/gi, ''))
                    if (resolvedNormSet.has(cleanMod) || resolvedNormSet.has(normMod(modName))) continue
                    resolvedMods.push({ guid, name: modName, quantity: count })
                    resolvedNormSet.add(cleanMod)
                  }
                }

                const unitPrice =
                  Number(p.unit_price) > 0
                    ? Number(p.unit_price)
                    : sQty > 0
                      ? Number(p.gross_sales ?? p.net_sales ?? 0) / sQty
                      : 0

                return {
                  guid: p.guid,
                  name: baseMenuName || p.name,
                  price: unitPrice,
                  quantity: sQty,
                  modifiers: resolvedMods,
                }
              }),
            })
          }

          const dayUsageMap = new Map<string, number>()
          const codexHandledIds = new Set<string>()
          const codexStep18Keys = new Set<string>()
          try {
            const codexRes = calculateDailyOrderConsumption(
              mp.storeId,
              mp.date,
              synthesizedTickets,
              recipesList as any,
              rawItems as any
            )
            for (const [, res] of codexRes.itemConsumption.entries()) {
              if (res.totalCalculatedUsage > 0) {
                dayUsageMap.set(res.inventoryItemId, res.totalCalculatedUsage)
              }
            }
            if (codexRes.coreHandledItemIds) {
              for (const id of codexRes.coreHandledItemIds) codexHandledIds.add(id)
            } else {
              for (const [, res] of codexRes.itemConsumption.entries()) {
                if (res.totalCalculatedUsage > 0) codexHandledIds.add(res.inventoryItemId)
              }
            }
            if (codexRes.step18ProcessedKeys) {
              for (const k of codexRes.step18ProcessedKeys) codexStep18Keys.add(k)
            }
          } catch (codexErr) {
            console.warn(`[VarianceAvT] Error en CODEX fallback (${mp.storeId} ${mp.date}):`, codexErr)
          }

          const matchesStageBChannel = (recipeType: string, groupName?: string, recipeHasExplicitDt?: boolean) => {
            const normalizedType = String(recipeType || '').trim().toLowerCase()
            if (!normalizedType || !normalizedType.startsWith('cogs_')) return true
            const resolved = resolveCogsTypeForDiningOption(groupName)
            const effective = resolved === 'cogs_drive_thru' && !recipeHasExplicitDt ? 'cogs_takeout' : resolved
            return normalizedType === effective
          }

          for (const pmixItem of pmixItems) {
            const qtySold = Number(pmixItem.quantity) || 0
            if (qtySold <= 0) continue
            // Party Trays ya emitieron alimentos, 254W Galones Vacios y empaques en CODEX Paso 1
            if (isPartyTrayMenuItem(pmixItem.name, pmixItem.guid)) continue

            const rawDbIngs = recipesByMenuGuid.get(pmixItem.guid) || []
            const channelForCogs =
              pmixItem.group_name && pmixItem.group_name !== 'Uncategorized' ? pmixItem.group_name : 'To Go'
            const pmixPkgChannel = resolvePackagingChannel({
              diningOption: channelForCogs,
              deliveryService: /uber|doordash|grubhub|postmates/i.test(channelForCogs) ? channelForCogs : undefined,
            })
            const isStep18Handled = Boolean(
              pmixItem.guid && codexStep18Keys.has(`${pmixItem.guid}::${pmixPkgChannel}`)
            )
            const burritoCut = computeBurritoCutInHalfContext({
              itemName: pmixItem.name,
              quantity: qtySold,
              modifierGuids: pmixItem.modifier_guids,
              menuItemNameByGuid: menuNameByGuid,
              hasModifierWaxCogs: (g) => {
                const mIngs = recipesByMenuGuid.get(g) || []
                const mHasDt = mIngs.some(
                  (x: any) =>
                    String(x.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
                    itemsByIdMap.has(String(x.inventory_item_id))
                )
                return mIngs.some(
                  (x: any) =>
                    String(x.inventory_item_id) === WAX_EL1254_ITEM_ID &&
                    String(x.type || '').trim().toLowerCase().startsWith('cogs_') &&
                    matchesStageBChannel(x.type || 'food', channelForCogs, mHasDt)
                )
              },
            })
            const dbIngs =
              burritoCut.cutInHalfShare > 0
                ? applyBurritoCutInHalfFoilReduction(rawDbIngs, burritoCut.cutInHalfShare)
                : rawDbIngs
            const hasExplicitDriveThru = rawDbIngs.some(
              (r: any) =>
                String(r.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
                itemsByIdMap.has(String(r.inventory_item_id))
            )
            const resolvedCogsChannel = resolveCogsTypeForDiningOption(channelForCogs)
            const effectiveCogsChannel =
              resolvedCogsChannel === 'cogs_drive_thru' && !hasExplicitDriveThru
                ? 'cogs_takeout'
                : resolvedCogsChannel
            for (const ing of dbIngs) {
              const rType = String(ing.type || 'food').trim().toLowerCase()
              const isCogsLine = rType.startsWith('cogs_')
              if (!isCogsLine && codexHandledIds.has(ing.inventory_item_id)) continue
              if (isCogsLine && isStep18Handled) continue
              if (
                String(ing.inventory_item_id) === PARTY_TRAY_EMPTY_GALLON_ITEM_ID &&
                codexHandledIds.has(PARTY_TRAY_EMPTY_GALLON_ITEM_ID)
              ) {
                continue
              }
              if (isCogsLine && rType !== effectiveCogsChannel) continue
              const catItem = itemsByIdMap.get(String(ing.inventory_item_id))
              if (!catItem) continue
              const rawU = calculateRawUsage(
                Number(ing.quantity) || 0,
                ing.unit || 'oz',
                catItem.yield_percent || 100,
                rType
              )
              const invU = calculateInventoryUsage(
                rawU.quantity * qtySold,
                rawU.unit,
                catItem.unit_type || 'pza',
                catItem.quantity_per_unit,
                catItem.unit_measure,
                String(catItem.id)
              )
              if (invU > 0) {
                dayUsageMap.set(String(catItem.id), (dayUsageMap.get(String(catItem.id)) || 0) + invU)
              }
            }

            // Modificadores Stage B (paridad con usage-sync: sin tope qtySold, sub-tacos escalados <= 3*qtySold y sin empaque)
            if (Array.isArray(pmixItem.modifier_guids) && pmixItem.modifier_guids.length > 0) {
              const isTacoPlateItem = /^\s*taco\s*plate\b/i.test(String(pmixItem.name || ''))
              const modCounts = new Map<string, number>()
              for (const g of pmixItem.modifier_guids) {
                if (g) modCounts.set(g, (modCounts.get(g) || 0) + 1)
              }
              const isSubTacoMod = (guid: string) =>
                isTacoPlateItem &&
                (SUB_TACO_MOD_GUIDS.has(guid) || /^taco\s+/i.test(String(menuNameByGuid.get(guid) || '').trim()))
              const totalRawSubTacoCount = isTacoPlateItem
                ? Array.from(modCounts.entries())
                    .filter(([g]) => isSubTacoMod(g))
                    .reduce((acc, [, c]) => acc + c, 0)
                : 0
              const subTacoScale =
                isTacoPlateItem && totalRawSubTacoCount > qtySold * 3 && totalRawSubTacoCount > 0
                  ? (qtySold * 3) / totalRawSubTacoCount
                  : 1

              for (const [modGuid, rawCount] of modCounts.entries()) {
                const isSubTaco = isSubTacoMod(modGuid)
                const effectiveModCount = isSubTaco ? rawCount * subTacoScale : rawCount
                if (effectiveModCount <= 0) continue

                const modIngs = recipesByMenuGuid.get(modGuid) || []
                if (modIngs.length === 0) continue
                const modHasExplicitDt = modIngs.some(
                  (x: any) =>
                    String(x.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
                    itemsByIdMap.has(String(x.inventory_item_id))
                )
                for (const modIng of modIngs) {
                  const modType = String(modIng.type || 'food').trim().toLowerCase()
                  const isModCogs = modType.startsWith('cogs_')
                  if (isSubTaco && isModCogs) continue
                  if (!isModCogs && codexHandledIds.has(modIng.inventory_item_id)) continue
                  if (
                    String(modIng.inventory_item_id) === PARTY_TRAY_EMPTY_GALLON_ITEM_ID &&
                    codexHandledIds.has(PARTY_TRAY_EMPTY_GALLON_ITEM_ID)
                  ) {
                    continue
                  }
                  if (!matchesStageBChannel(modType, channelForCogs, modHasExplicitDt)) continue
                  const modItem = itemsByIdMap.get(String(modIng.inventory_item_id))
                  if (!modItem) continue
                  const rawM = calculateRawUsage(
                    Number(modIng.quantity) || 0,
                    modIng.unit || 'oz',
                    modItem.yield_percent || 100,
                    modType
                  )
                  const invM = calculateInventoryUsage(
                    rawM.quantity * effectiveModCount,
                    rawM.unit,
                    modItem.unit_type || 'pza',
                    modItem.quantity_per_unit,
                    modItem.unit_measure,
                    String(modItem.id)
                  )
                  if (invM > 0) {
                    dayUsageMap.set(String(modItem.id), (dayUsageMap.get(String(modItem.id)) || 0) + invM)
                  }
                }
              }
            }

            if (burritoCut.fallbackWaxUnits > 0 && !isStep18Handled) {
              const waxCat = itemsByIdMap.get(WAX_EL1254_ITEM_ID)
              if (waxCat) {
                const waxQtyPerUnit = getBurritoCutInHalfWaxQtyPerUnit(channelForCogs)
                const rawW = calculateRawUsage(waxQtyPerUnit, 'pza', waxCat.yield_percent || 100, effectiveCogsChannel)
                const invW = calculateInventoryUsage(
                  rawW.quantity * burritoCut.fallbackWaxUnits,
                  rawW.unit,
                  waxCat.unit_type || 'pza',
                  waxCat.quantity_per_unit,
                  waxCat.unit_measure,
                  String(waxCat.id)
                )
                if (invW > 0) {
                  dayUsageMap.set(WAX_EL1254_ITEM_ID, (dayUsageMap.get(WAX_EL1254_ITEM_ID) || 0) + invW)
                }
              }
            }
          }

          for (const [itId, theoVal] of dayUsageMap.entries()) {
            if (PROTEIN_ID_TO_KEY.has(itId) || !Number.isFinite(theoVal) || theoVal <= 0) continue
            const key = `${mp.storeId}::${itId}`
            let dMap = usageTheoByStoreItemDate.get(key)
            if (!dMap) {
              dMap = new Map<string, number>()
              usageTheoByStoreItemDate.set(key, dMap)
            }
            dMap.set(mp.date, (dMap.get(mp.date) || 0) + theoVal)
          }
        }
      }
    }

    // Indexar último sobrante cocido al cierre por sucursal -> sumar última captura de cada tienda activa en el cierre del rango
    const latestSobranteByStore = new Map<
      number,
      {
        date: string
        by: string | null
        parsed: Partial<Record<ActiveProteinKey | 'arroz' | 'frijol', number>>
      }
    >()
    for (const row of sobranteRows) {
      const sId = Number(row.store_id)
      if (!targetNumericIdSet.has(sId)) continue
      const parsed = parseSobranteChecklistAnswers(row.answers)
      if (Object.keys(parsed).length === 0) continue
      const cDate = String(row.checklist_date || '')
      const prev = latestSobranteByStore.get(sId)
      if (!prev || cDate >= prev.date) {
        latestSobranteByStore.set(sId, {
          date: cDate,
          by: row.user_name ? String(row.user_name) : null,
          parsed,
        })
      }
    }

    const getAggregatedClosingSobrante = (
      key: ActiveProteinKey | 'arroz' | 'frijol',
      scopedStoreIds?: number[]
    ): { lbs: number; date: string | null; by: string | null } | null => {
      const ids = scopedStoreIds && scopedStoreIds.length > 0 ? scopedStoreIds : targetNumericIds
      let total = 0
      let found = false
      let latestDate: string | null = null
      let latestBy: string | null = null
      for (const sId of ids) {
        const entry = latestSobranteByStore.get(sId)
        if (!entry || entry.parsed[key] === undefined) continue
        total += entry.parsed[key]!
        found = true
        if (!latestDate || entry.date >= latestDate) {
          latestDate = entry.date
          latestBy = ids.length === 1 ? entry.by : null
        }
      }
      return found ? { lbs: round2(total), date: latestDate, by: latestBy } : null
    }

    // 4.5 Lookback causal ligero (28d) acotado EXCLUSIVAMENTE a los ~21 insumos de Aguas/Salsabar/Granel (Food Cost puro)
    const pureFoodMassBalanceItems = rawItems.filter(
      (it: any) =>
        it?.id &&
        !PROTEIN_ID_TO_KEY.has(String(it.id)) &&
        isPureFoodMassBalanceItem({ id: String(it.id), name: String(it.name || '') })
    )
    const pureFoodMbIds = pureFoodMassBalanceItems.map((it: any) => String(it.id))
    const pureFoodMbIdSet = new Set<string>(pureFoodMbIds)

    const storeMbRates = new Map<number, { weekday: Map<string, number>; weekend: Map<string, number> }>()
    const salesByStoreDate = new Map<string, number>()
    for (const sr of salesRows) {
      const rawS = String(sr.store_id || '').trim()
      const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeByGuid.get(rawS)?.id ?? null
      if (sId === null || !targetNumericIdSet.has(sId)) continue
      salesByStoreDate.set(`${sId}::${String(sr.business_date)}`, Math.max(0, Number(sr.net_sales || 0)))
    }

    if (needsSalsabar && pureFoodMbIds.length > 0) {
      const histStart = addDaysIso(startDate, -35)
      const [histMbCounts, histMbOrders] = await Promise.all([
        fetchAllRows<any>((from, to) => {
          let q = supabase
            .from('inventory_counts')
            .select('id, store_id, inventory_item_id, count_date, quantity_on_hand, counted_by, notes')
            .or('counted_by.is.null,counted_by.neq.AUTO_CYCLE_V2')
            .in('inventory_item_id', pureFoodMbIds)
            .gte('count_date', histStart)
            .lt('count_date', anchorLookbackStart)
            .order('count_date', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to)
          if (isRestrictedStoreScope && possibleCountStoreTokens.length > 0) {
            q = q.in('store_id', possibleCountStoreTokens)
          }
          return q
        }),
        fetchAllRows<any>((from, to) => {
          let q = supabase
            .from('inventory_order_lines')
            .select(
              'id, inventory_item_id, final_qty, adjusted_qty, calculated_qty, inventory_orders!inner(id, store_id, order_date, status, order_type)'
            )
            .in('inventory_item_id', pureFoodMbIds)
            .in('inventory_orders.status', ['sent', 'received'])
            .in('inventory_orders.order_type', ['daily', 'liquids'])
            .gte('inventory_orders.order_date', histStart)
            .lt('inventory_orders.order_date', globalMinT0)
            .order('id', { ascending: true })
            .range(from, to)
          if (isRestrictedStoreScope) {
            q = q.in('inventory_orders.store_id', targetNumericIds)
          }
          return q
        }),
      ])
      const histMbSales = await fetchAllRows<any>((from, to) => {
        let q = supabase
          .from('sales_daily_cache')
          .select('id, store_id, business_date, net_sales, order_count')
          .gte('business_date', histStart)
          .lt('business_date', startDate)
          .order('id', { ascending: true })
          .range(from, to)
        if (isRestrictedStoreScope && targetGuids.length > 0) {
          q = q.in('store_id', targetGuids)
        }
        return q
      })

      const histSalesByStore = new Map<number, HistoricalDailySalesPoint[]>()
      for (const sr of histMbSales) {
        const rawS = String(sr.store_id || '').trim()
        const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeByGuid.get(rawS)?.id ?? null
        if (sId === null || !targetNumericIdSet.has(sId)) continue
        const bDate = String(sr.business_date || '')
        const netS = Math.max(0, Number(sr.net_sales || 0))
        salesByStoreDate.set(`${sId}::${bDate}`, netS)
        const arr = histSalesByStore.get(sId) || []
        arr.push({ businessDate: bDate, netSales: netS, orderCount: Number(sr.order_count || 0) })
        histSalesByStore.set(sId, arr)
      }

      const histCountsByStore = new Map<number, HistoricalCountPoint[]>()
      for (const c of [...histMbCounts, ...rawCounts]) {
        const iid = String(c.inventory_item_id || '')
        if (!pureFoodMbIdSet.has(iid) || !isHumanPhysicalCount(c)) continue
        const cDate = String(c.count_date || '')
        if (cDate >= startDate) continue
        const rawS = String(c.store_id || '').trim()
        const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeByGuid.get(rawS)?.id ?? null
        if (sId === null || !targetNumericIdSet.has(sId)) continue
        const arr = histCountsByStore.get(sId) || []
        arr.push({
          inventoryItemId: iid,
          countDate: cDate,
          quantityOnHand: Number(c.quantity_on_hand),
          countedBy: c.counted_by,
          notes: c.notes,
        })
        histCountsByStore.set(sId, arr)
      }

      const histArrivalsByStore = new Map<number, HistoricalOrderArrivalPoint[]>()
      for (const ln of [...histMbOrders, ...orderLineRows]) {
        const iid = String(ln.inventory_item_id || '')
        if (!pureFoodMbIdSet.has(iid)) continue
        const ord = Array.isArray(ln.inventory_orders) ? ln.inventory_orders[0] : ln.inventory_orders
        if (!ord || String(ord.order_date || '') >= startDate) continue
        const sId = Number(ord.store_id)
        if (!targetNumericIdSet.has(sId)) continue
        const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
        if (!Number.isFinite(qty) || qty <= 0) continue
        const arr = histArrivalsByStore.get(sId) || []
        arr.push({
          inventoryItemId: iid,
          orderDate: String(ord.order_date),
          deliveredQty: qty,
          parValue: 0,
          calculatedQty: qty,
        })
        histArrivalsByStore.set(sId, arr)
      }

      const mbCatalog = pureFoodMassBalanceItems.map((it: any) => ({
        id: String(it.id),
        name: String(it.name || ''),
      }))
      const sDow = new Date(`${startDate}T12:00:00Z`).getUTCDay()
      const weekdayRef = sDow === 0 || sDow === 6 ? addDaysIso(startDate, 2) : startDate
      const weekendRef = sDow === 0 ? startDate : addDaysIso(startDate, 7 - sDow)

      for (const sId of targetNumericIds) {
        const sCounts = histCountsByStore.get(sId) || []
        const sSales = histSalesByStore.get(sId) || []
        if (sCounts.length === 0 || sSales.length === 0) continue
        const sArrivals = histArrivalsByStore.get(sId) || []

        const wdRes = calculateCausalMassBalanceFromSeries({
          businessDate: weekdayRef,
          items: mbCatalog,
          counts: sCounts,
          arrivals: sArrivals,
          // Ancla sintética de $1,000 en la fecha objetivo (estrictamente fuera de `< startDate`) para extraer
          // `ratePer1kNetSales` causal sin leer ventas futuras ni disparar `status: 'unavailable'`.
          sales: [...sSales, { businessDate: weekdayRef, netSales: 1000, orderCount: 50 }],
        })
        const weRes = calculateCausalMassBalanceFromSeries({
          businessDate: weekendRef,
          items: mbCatalog,
          counts: sCounts,
          arrivals: sArrivals,
          sales: [
            ...sSales,
            { businessDate: addDaysIso(weekendRef, -1), netSales: 1000, orderCount: 50 },
            { businessDate: weekendRef, netSales: 1000, orderCount: 50 },
          ],
        })
        const wdMap = new Map<string, number>()
        const weMap = new Map<string, number>()
        for (const [iid, det] of wdRes.detailsByItemId.entries()) {
          if (det.sampleCount >= 2 && det.ratePer1kNetSales > 0) wdMap.set(iid, det.ratePer1kNetSales)
        }
        for (const [iid, det] of weRes.detailsByItemId.entries()) {
          if (det.sampleCount >= 2 && det.ratePer1kNetSales > 0) weMap.set(iid, det.ratePer1kNetSales)
        }
        storeMbRates.set(sId, { weekday: wdMap, weekend: weMap })
      }
    }

    // 5. Construir matriz AvT limpia (8 carnes + alimentos con receta POS + ~21 Aguas/Salsabar/Granel)
    const avtList: AvTItem[] = []
    const salsabarPosOverlapUsdByItemId = new Map<string, number>()

    for (const item of rawItems) {
      const itemId = String(item.id)
      const proteinKey = PROTEIN_ID_TO_KEY.get(itemId)
      const isMeat = Boolean(proteinKey)
      const isSalsabarFood = !isMeat && pureFoodMbIdSet.has(itemId)

      // Excluir empaques/químicos/uniformes que no pertenecen al Food Cost puro cuando no se pide explícitamente Packaging
      if (!isMeat && !isSalsabarFood && categoryFilter !== 'Packaging' && isNonFoodCogsOrSupplyItem({ id: itemId, name: String(item.name || '') })) {
        continue
      }

      const category = classifyInventoryCategory(item, isMeat)
      if (categoryFilter !== 'all' && category !== categoryFilter) {
        continue
      }

      const itemSpans = spansByItem.get(itemId) || []

      if (isMeat && proteinKey) {
        const currentBagLbs = getHistoricalMeatBagLbs(proteinKey, endDate)
        const bagCostStore = Number(item.purchase_unit_cost || 0)
        const costPerRawLbStore = currentBagLbs > 0 ? bagCostStore / currentBagLbs : 0
        const bodegaRatio = BODEGA_COST_RATIO_BY_PROTEIN[proteinKey] ?? 1 / 1.2
        const costPerRawLbBodega = costPerRawLbStore * bodegaRatio
        const yieldPct = Number(item.yield_percent || MEAT_COOKING_YIELDS[proteinKey] * 100 || 100)
        const yieldRatio = yieldPct > 0 ? yieldPct / 100 : 1

        let totalActualRawLbs = 0
        let totalActualBagsEquiv = 0
        let totalTheoRawLbs = 0
        let totalOpeningBags = 0
        let totalArrivedBags = 0
        let totalEndingBags = 0
        let totalSpanDaysWeighted = 0
        let minAnchorT0 = ''
        let maxAnchorT1 = ''
        const measuredStoreIds: number[] = []

        for (const sp of itemSpans) {
          const w0 = getHistoricalMeatBagLbs(proteinKey, sp.t0)
          const w1 = getHistoricalMeatBagLbs(proteinKey, sp.t1)

          const arrivalMap = arrivalsByStoreItemDate.get(`${sp.storeId}::${itemId}`)
          let storeArrivedBags = 0
          let storeArrivedLbs = 0
          for (let step = 0; step < sp.spanDays; step++) {
            const dOrd = addDaysIso(sp.t0, step) // [t0, t1)
            const bagsOnDay = arrivalMap?.get(dOrd) || 0
            if (bagsOnDay > 0) {
              storeArrivedBags += bagsOnDay
              storeArrivedLbs += bagsOnDay * getHistoricalMeatBagLbs(proteinKey, dOrd)
            }
          }

          let storeTransferBags = 0
          let storeTransferLbs = 0
          for (let step = 1; step <= sp.spanDays; step++) {
            const dBiz = addDaysIso(sp.t0, step) // (t0, t1]
            const netTrans = transferNetMap.get(`${sp.storeId}::${itemId}::${dBiz}`)?.netQty || 0
            if (netTrans !== 0) {
              storeTransferBags += netTrans
              storeTransferLbs += netTrans * getHistoricalMeatBagLbs(proteinKey, dBiz)
            }
          }

          const storeActualLbs = sp.countT0 * w0 + storeArrivedLbs + storeTransferLbs - sp.countT1 * w1
          if (storeActualLbs < -0.01) {
            continue
          }
          const clampedActualLbs = Math.max(0, storeActualLbs)
          const storeActualBags = currentBagLbs > 0 ? clampedActualLbs / currentBagLbs : 0

          measuredStoreIds.push(sp.storeId)
          if (!minAnchorT0 || sp.t0 < minAnchorT0) minAnchorT0 = sp.t0
          if (!maxAnchorT1 || sp.t1 > maxAnchorT1) maxAnchorT1 = sp.t1
          totalSpanDaysWeighted += sp.spanDays

          // Consumo teórico POS estrictamente sobre los mismos días (t0, t1] de esa tienda
          const theoMap = meatTheoByStoreKeyDate.get(`${sp.storeId}::${proteinKey}`)
          let storeTheoLbs = 0
          for (let step = 1; step <= sp.spanDays; step++) {
            const dBiz = addDaysIso(sp.t0, step) // (t0, t1]
            storeTheoLbs += theoMap?.get(dBiz) || 0
          }

          totalOpeningBags += sp.countT0
          totalArrivedBags += storeArrivedBags + storeTransferBags
          totalEndingBags += sp.countT1
          totalActualRawLbs += clampedActualLbs
          totalActualBagsEquiv += storeActualBags
          totalTheoRawLbs += storeTheoLbs
        }

        if (measuredStoreIds.length > 0) {
          const avgSpanDays = round2(totalSpanDaysWeighted / measuredStoreIds.length)
          const actualQty = round2(totalActualRawLbs)
          const theoreticalQty = round2(totalTheoRawLbs)
          const varianceLbs = round2(actualQty - theoreticalQty)
          const varianceBags = currentBagLbs > 0 ? round2(varianceLbs / currentBagLbs) : 0
          const variancePct = theoreticalQty > 0 ? round2((varianceLbs / theoreticalQty) * 100) : 0
          const efficiencyPct = actualQty > 0 ? round2((theoreticalQty / actualQty) * 100) : 0
          const actualDollar = round2(actualQty * costPerRawLbStore)
          const theoreticalDollar = round2(theoreticalQty * costPerRawLbStore)
          const dollarLoss = round2(varianceLbs * costPerRawLbStore)
          const bodegaDollarLoss = round2(varianceLbs * costPerRawLbBodega)
          const proteinScoopSpec = getProteinScoopSpec(proteinKey)
          const cookedVarianceOz = varianceLbs * 16 * yieldRatio
          const excessTacosEquiv =
            proteinScoopSpec.tacoOz > 0 ? round2(cookedVarianceOz / proteinScoopSpec.tacoOz) : 0
          const wipCoolerNote = avgSpanDays < 5
          const sobranteInfo = getAggregatedClosingSobrante(proteinKey, measuredStoreIds)

          let status: AvTItem['status'] = 'normal'
          if (
            (proteinKey === 'asada' && (variancePct > 10 || varianceBags >= 5 || dollarLoss >= 300)) ||
            dollarLoss > 150 ||
            (actualQty > 0 && efficiencyPct < 85)
          ) {
            status = 'critical'
          } else if (
            (proteinKey === 'asada' && variancePct > 5 && (varianceBags >= 2 || dollarLoss >= 120)) ||
            dollarLoss > 50 ||
            (actualQty > 0 && efficiencyPct < 92)
          ) {
            status = 'warning'
          } else if (efficiencyPct >= 96 && efficiencyPct <= 104) {
            status = 'efficient'
          }

          avtList.push({
            id: itemId,
            name: item.name,
            category: 'Meat',
            unit_measure: 'lb',
            unit_cost: round4(costPerRawLbStore),
            bodega_unit_cost: round4(costPerRawLbBodega),
            actual_qty: actualQty,
            theoretical_qty: theoreticalQty,
            variance_qty: varianceLbs,
            variance_pct: variancePct,
            waste_qty: 0,
            unexplained_variance: round2(Math.max(0, varianceLbs)),
            efficiency_pct: efficiencyPct,
            actual_dollar: actualDollar,
            theoretical_dollar: theoreticalDollar,
            dollar_loss: dollarLoss,
            bodega_dollar_loss: bodegaDollarLoss,
            status,
            dataSource: 'real',
            hasRealInventoryData: true,
            measurement_mode: 'pos_recipe',
            is_meat: true,
            meat_key: proteinKey,
            bag_weight_lbs: currentBagLbs,
            bag_cost: round2(bagCostStore),
            actual_bags: round2(totalActualBagsEquiv),
            theoretical_bags: currentBagLbs > 0 ? round2(theoreticalQty / currentBagLbs) : 0,
            variance_bags: varianceBags,
            variance_lbs: varianceLbs,
            excess_tacos_equiv: excessTacosEquiv,
            yield_pct: yieldPct,
            span_days: avgSpanDays,
            measured_stores_count: measuredStoreIds.length,
            wip_cooler_note: wipCoolerNote,
            period_anchor_start: minAnchorT0,
            period_anchor_end: maxAnchorT1,
            opening_count_units: round2(totalOpeningBags),
            arrived_units: round2(totalArrivedBags),
            ending_count_units: round2(totalEndingBags),
            closing_sobrante_cooked_lbs: sobranteInfo?.lbs ?? null,
            closing_sobrante_date: sobranteInfo?.date ?? null,
            closing_sobrante_by: sobranteInfo?.by ?? null,
          })
        } else {
          // Sin >= 2 conteos físicos humanos en el rango: reportar teórico POS real y estado honesto 'unmeasured'
          let windowTheoLbs = 0
          const windowDays = diffCalendarDays(startDate, endDate) + 1
          for (const sId of targetNumericIds) {
            const theoMap = meatTheoByStoreKeyDate.get(`${sId}::${proteinKey}`)
            for (let step = 0; step < windowDays; step++) {
              windowTheoLbs += theoMap?.get(addDaysIso(startDate, step)) || 0
            }
          }
          const theoreticalQty = round2(windowTheoLbs)
          const sobranteInfo = getAggregatedClosingSobrante(proteinKey)

          avtList.push({
            id: itemId,
            name: item.name,
            category: 'Meat',
            unit_measure: 'lb',
            unit_cost: round4(costPerRawLbStore),
            bodega_unit_cost: round4(costPerRawLbBodega),
            actual_qty: 0,
            theoretical_qty: theoreticalQty,
            variance_qty: 0,
            variance_pct: 0,
            waste_qty: 0,
            unexplained_variance: 0,
            efficiency_pct: 0,
            actual_dollar: 0,
            theoretical_dollar: round2(theoreticalQty * costPerRawLbStore),
            dollar_loss: 0,
            bodega_dollar_loss: 0,
            status: 'unmeasured',
            dataSource: 'unmeasured',
            hasRealInventoryData: false,
            measurement_mode: 'pos_recipe',
            is_meat: true,
            meat_key: proteinKey,
            bag_weight_lbs: currentBagLbs,
            bag_cost: round2(bagCostStore),
            actual_bags: 0,
            theoretical_bags: currentBagLbs > 0 ? round2(theoreticalQty / currentBagLbs) : 0,
            variance_bags: 0,
            variance_lbs: 0,
            excess_tacos_equiv: 0,
            yield_pct: yieldPct,
            span_days: 0,
            measured_stores_count: 0,
            wip_cooler_note: false,
            closing_sobrante_cooked_lbs: sobranteInfo?.lbs ?? null,
            closing_sobrante_date: sobranteInfo?.date ?? null,
            closing_sobrante_by: sobranteInfo?.by ?? null,
          })
        }
        continue
      }

      // Insumos NO cárnicos observables en POS (`inventory_usage_log`)
      const isPapelito = itemId === PAPELITO_ITEM_ID
      const qpu = Math.max(1, Number(item.quantity_per_unit || 1))
      const rawPurchaseCost = Number(item.purchase_unit_cost || 0)
      if (rawPurchaseCost <= 0) continue

      // Para Papelito Para Torta (contado/pedido/logueado en piezas individuales frente a caja de 60),
      // normalizar cantidades entre `quantity_per_unit` (60) para expresar todo en unidades de compra (`Case`).
      const purchaseUnitDivisor = isPapelito ? qpu : 1
      const unitLabel = isPapelito ? `Case (${qpu} pza)` : String(item.unit_type || item.unit_measure || 'unit')
      const unitCost = rawPurchaseCost
      const isExternalDirectSupplier =
        externalSupplierIds.has(itemId) ||
        EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS.has(itemId) ||
        item.sku === '251W' ||
        item.sku === '253W'
      const bodegaUnitCost = isExternalDirectSupplier ? rawPurchaseCost : rawPurchaseCost * 0.9

      let totalActualPurchaseUnits = 0
      let totalTheoPurchaseUnits = 0
      let totalSalsabarPosOverlapUnits = 0
      let totalOpeningUnits = 0
      let totalArrivedUnits = 0
      let totalEndingUnits = 0
      let totalSpanDaysWeighted = 0
      let minAnchorT0 = ''
      let maxAnchorT1 = ''
      const measuredStoreIds: number[] = []

      const isSeasonalBev =
        isSalsabarFood && isSeasonalBeverageMassBalanceItem({ id: itemId, name: String(item.name || '') })

      interface StoreNonMeatRow {
        storeId: number
        t0: string
        t1: string
        spanDays: number
        openingNorm: number
        arrivedNorm: number
        endingNorm: number
        actualNorm: number
        theoNorm: number
        posAlreadyNorm: number
      }
      const perStoreRows: StoreNonMeatRow[] = []

      for (const sp of itemSpans) {
        const arrivalMap = arrivalsByStoreItemDate.get(`${sp.storeId}::${itemId}`)
        let storeArrived = 0
        for (let step = 0; step < sp.spanDays; step++) {
          storeArrived += arrivalMap?.get(addDaysIso(sp.t0, step)) || 0
        }

        let storeTransfer = 0
        for (let step = 1; step <= sp.spanDays; step++) {
          storeTransfer += transferNetMap.get(`${sp.storeId}::${itemId}::${addDaysIso(sp.t0, step)}`)?.netQty || 0
        }

        const rawStoreActual = sp.countT0 + storeArrived + storeTransfer - sp.countT1
        if (rawStoreActual < -0.01) {
          continue
        }
        const clampedStoreActual = Math.max(0, rawStoreActual)
        const storeActualNorm = clampedStoreActual / purchaseUnitDivisor

        const theoMap = usageTheoByStoreItemDate.get(`${sp.storeId}::${itemId}`)
        let rawPosUsage = 0
        for (let step = 1; step <= sp.spanDays; step++) {
          rawPosUsage += theoMap?.get(addDaysIso(sp.t0, step)) || 0
        }
        const posAlreadyNorm = rawPosUsage / purchaseUnitDivisor

        let storeTheoNorm = 0
        if (isSalsabarFood) {
          const rates = storeMbRates.get(sp.storeId)
          const wdRate = rates?.weekday.get(itemId) || 0
          const weRate = rates?.weekend.get(itemId) || wdRate
          // Si esta sucursal específica carece de línea base histórica válida (`sampleCount >= 2`), omitirla
          // del agregado para no inflar `dollar_loss` comparando real > 0 contra esperado = 0.
          if (wdRate <= 0 && weRate <= 0) {
            continue
          }
          let expectedRaw = 0
          for (let step = 1; step <= sp.spanDays; step++) {
            const dBiz = addDaysIso(sp.t0, step)
            const dow = new Date(`${dBiz}T12:00:00Z`).getUTCDay()
            const daySales = salesByStoreDate.get(`${sp.storeId}::${dBiz}`) || 0
            const rate = dow === 0 || dow === 6 ? (weRate || wdRate) : (wdRate || weRate)
            expectedRaw += (daySales / 1000) * rate
          }
          storeTheoNorm = expectedRaw / purchaseUnitDivisor
        } else {
          storeTheoNorm = posAlreadyNorm
        }

        perStoreRows.push({
          storeId: sp.storeId,
          t0: sp.t0,
          t1: sp.t1,
          spanDays: sp.spanDays,
          openingNorm: sp.countT0 / purchaseUnitDivisor,
          arrivedNorm: (storeArrived + storeTransfer) / purchaseUnitDivisor,
          endingNorm: sp.countT1 / purchaseUnitDivisor,
          actualNorm: storeActualNorm,
          theoNorm: storeTheoNorm,
          posAlreadyNorm,
        })
      }

      // Normalización climática de cadena para bebidas estacionales (Champurrado/Aguas): si un frente frío u ola
      // de calor mueve >=15% a TODA la cadena (>=5 tiendas), escalar el baseline por la mediana de la cadena para
      // aislar fugas reales de sucursal sin falsas alarmas por clima.
      let seasonalChainFactor = 1
      if (isSeasonalBev && perStoreRows.length >= 5) {
        const ratios = perStoreRows
          .filter((r) => r.theoNorm > 0 && r.actualNorm > 0)
          .map((r) => r.actualNorm / r.theoNorm)
        if (ratios.length >= 5) {
          const med = computeRobustMedian(ratios)
          if (Number.isFinite(med) && (med > 1.15 || med < 0.85)) {
            seasonalChainFactor = med
          }
        }
      }

      for (const r of perStoreRows) {
        measuredStoreIds.push(r.storeId)
        if (!minAnchorT0 || r.t0 < minAnchorT0) minAnchorT0 = r.t0
        if (!maxAnchorT1 || r.t1 > maxAnchorT1) maxAnchorT1 = r.t1
        totalSpanDaysWeighted += r.spanDays
        totalOpeningUnits += r.openingNorm
        totalArrivedUnits += r.arrivedNorm
        totalEndingUnits += r.endingNorm
        totalActualPurchaseUnits += r.actualNorm
        totalTheoPurchaseUnits += r.theoNorm * seasonalChainFactor
        totalSalsabarPosOverlapUnits += r.posAlreadyNorm
      }

      if (isSalsabarFood && totalSalsabarPosOverlapUnits > 0) {
        salsabarPosOverlapUsdByItemId.set(itemId, round2(totalSalsabarPosOverlapUnits * unitCost))
      }

      if (measuredStoreIds.length > 0) {
        // Solo emitir insumos que tengan actividad POS teórica o consumo físico real
        if (totalTheoPurchaseUnits <= 0 && totalActualPurchaseUnits <= 0) continue
        // Si no existe ningún registro teórico en POS para este ítem (ej. insumo sin receta POS), no fabricar pérdida falsa
        if (totalTheoPurchaseUnits <= 0) continue

        const actualQty = round2(totalActualPurchaseUnits)
        const theoreticalQty = round2(totalTheoPurchaseUnits)
        const varianceQty = round2(actualQty - theoreticalQty)
        const variancePct = theoreticalQty > 0 ? round2((varianceQty / theoreticalQty) * 100) : 0
        const efficiencyPct = actualQty > 0 ? round2((theoreticalQty / actualQty) * 100) : 0
        const actualDollar = round2(actualQty * unitCost)
        const theoreticalDollar = round2(theoreticalQty * unitCost)
        const dollarLoss = round2(varianceQty * unitCost)
        const bodegaDollarLoss = round2(varianceQty * bodegaUnitCost)
        const avgSpanDays = round2(totalSpanDaysWeighted / measuredStoreIds.length)

        const sobranteKey =
          itemId === 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'
            ? 'arroz'
            : itemId === '557d9414-c769-4399-a6cc-15bb81cba85f'
              ? 'frijol'
              : null
        const sobranteInfo = sobranteKey ? getAggregatedClosingSobrante(sobranteKey, measuredStoreIds) : null

        let status: AvTItem['status'] = 'normal'
        if (dollarLoss > 150 || (actualQty > 0 && efficiencyPct < 85)) {
          status = 'critical'
        } else if (dollarLoss > 50 || (actualQty > 0 && efficiencyPct < 92)) {
          status = 'warning'
        } else if (efficiencyPct >= 96 && efficiencyPct <= 104) {
          status = 'efficient'
        }

        avtList.push({
          id: itemId,
          name: item.name,
          category,
          unit_measure: unitLabel,
          unit_cost: round2(unitCost),
          bodega_unit_cost: round2(bodegaUnitCost),
          actual_qty: actualQty,
          theoretical_qty: theoreticalQty,
          variance_qty: varianceQty,
          variance_pct: variancePct,
          waste_qty: 0,
          unexplained_variance: round2(Math.max(0, varianceQty)),
          efficiency_pct: efficiencyPct,
          actual_dollar: actualDollar,
          theoretical_dollar: theoreticalDollar,
          dollar_loss: dollarLoss,
          bodega_dollar_loss: bodegaDollarLoss,
          status,
          dataSource: 'real',
          hasRealInventoryData: true,
          measurement_mode: isSalsabarFood ? 'salsabar_benchmark' : 'pos_recipe',
          is_meat: false,
          span_days: avgSpanDays,
          measured_stores_count: measuredStoreIds.length,
          wip_cooler_note: false,
          period_anchor_start: minAnchorT0,
          period_anchor_end: maxAnchorT1,
          opening_count_units: round2(totalOpeningUnits),
          arrived_units: round2(totalArrivedUnits),
          ending_count_units: round2(totalEndingUnits),
          closing_sobrante_cooked_lbs: sobranteInfo?.lbs ?? null,
          closing_sobrante_date: sobranteInfo?.date ?? null,
          closing_sobrante_by: sobranteInfo?.by ?? null,
        })
      } else {
        // Sin conteos físicos suficientes: mostrar solo si tiene consumo teórico POS real en [startDate, endDate]
        let rawWindowTheo = 0
        const windowDays = diffCalendarDays(startDate, endDate) + 1
        for (const sId of targetNumericIds) {
          const theoMap = usageTheoByStoreItemDate.get(`${sId}::${itemId}`)
          for (let step = 0; step < windowDays; step++) {
            rawWindowTheo += theoMap?.get(addDaysIso(startDate, step)) || 0
          }
        }
        const theoreticalQty = round2(rawWindowTheo / purchaseUnitDivisor)
        if (theoreticalQty <= 0) continue

        avtList.push({
          id: itemId,
          name: item.name,
          category,
          unit_measure: unitLabel,
          unit_cost: round2(unitCost),
          bodega_unit_cost: round2(bodegaUnitCost),
          actual_qty: 0,
          theoretical_qty: theoreticalQty,
          variance_qty: 0,
          variance_pct: 0,
          waste_qty: 0,
          unexplained_variance: 0,
          efficiency_pct: 0,
          actual_dollar: 0,
          theoretical_dollar: round2(theoreticalQty * unitCost),
          dollar_loss: 0,
          bodega_dollar_loss: 0,
          status: 'unmeasured',
          dataSource: 'unmeasured',
          hasRealInventoryData: false,
          measurement_mode: isSalsabarFood ? 'salsabar_benchmark' : 'pos_recipe',
          is_meat: false,
          span_days: 0,
          measured_stores_count: 0,
          wip_cooler_note: false,
        })
      }
    }

    // Ordenamiento:
    // 1) Ítems medidos primero sobre 'unmeasured' cuando tienen pérdida o movimiento real,
    // 2) Mayor pérdida en dólares ($ Loss DESC), y desempate por Carne Asada y mayor gasto teórico.
    avtList.sort((a, b) => {
      const aMeasured = a.hasRealInventoryData ? 1 : 0
      const bMeasured = b.hasRealInventoryData ? 1 : 0
      if (aMeasured !== bMeasured) return bMeasured - aMeasured
      if (b.dollar_loss !== a.dollar_loss) return b.dollar_loss - a.dollar_loss
      if (a.meat_key === 'asada' && b.meat_key !== 'asada') return -1
      if (b.meat_key === 'asada' && a.meat_key !== 'asada') return 1
      return b.theoretical_dollar - a.theoretical_dollar
    })

    const measuredItems = avtList.filter((i) => i.hasRealInventoryData)
    const measuredTheoDollar = round2(measuredItems.reduce((sum, i) => sum + i.theoretical_dollar, 0))
    const allItemsTheoreticalDollar = round2(avtList.reduce((sum, i) => sum + i.theoretical_dollar, 0))
    const totalActualDollar = round2(measuredItems.reduce((sum, i) => sum + i.actual_dollar, 0))
    const totalDollarLoss = round2(
      measuredItems.reduce((sum, i) => sum + (i.dollar_loss > 0 ? i.dollar_loss : 0), 0)
    )
    const totalBodegaDollarLoss = round2(
      measuredItems.reduce((sum, i) => sum + ((i.bodega_dollar_loss || 0) > 0 ? i.bodega_dollar_loss || 0 : 0), 0)
    )
    const netDollarVariance = round2(measuredItems.reduce((sum, i) => sum + i.dollar_loss, 0))
    const overallEfficiencyPct =
      totalActualDollar > 0 ? round2((measuredTheoDollar / totalActualDollar) * 100) : 0

    // Si hay ítems medidos, el KPI de Costo Teórico usa exactamente el mismo universo medido para que Theo vs Real sea 1:1 comparable
    const totalTheoreticalDollar = measuredItems.length > 0 ? measuredTheoDollar : allItemsTheoreticalDollar

    const asadaItem = avtList.find((i) => i.meat_key === 'asada') || null

    // 6. Puente Conciliatorio Food Cost Puro (Teórico POS + Aguas/Salsabar + Varianza Física vs. Facturado Bodega QBO)
    const rawItemById = new Map<string, any>(rawItems.map((it: any) => [String(it.id), it]))
    let theoreticalPosFoodUsd = 0
    let theoreticalPosPackagingUsd = 0
    const fcStoresPerDate = new Map<string, Set<string>>()
    for (const fc of fcCacheRows || []) {
      const fcNetSales = Number(fc.net_sales || 0)
      const val = resolveCachedFoodCostDollars(fc)
      const pkgVal = Number(fc.packaging_cost || 0)
      if (isInvalidFoodCostCacheRow(val, fcNetSales)) continue
      if (isInvalidFoodCostCacheRow(pkgVal, fcNetSales)) continue
      if (fc.business_date && fc.store_id && (fcNetSales > 0 || val > 0 || pkgVal > 0)) {
        const bDate = String(fc.business_date)
        let stSet = fcStoresPerDate.get(bDate)
        if (!stSet) {
          stSet = new Set<string>()
          fcStoresPerDate.set(bDate, stSet)
        }
        stSet.add(String(fc.store_id))
      }
      if (Number.isFinite(val) && val > 0) theoreticalPosFoodUsd += val
      if (Number.isFinite(pkgVal) && pkgVal > 0) theoreticalPosPackagingUsd += pkgVal
    }
    const expectedFcStoresPerDay = Math.max(1, targetGuids.length)
    let fullyCoveredFcDays = 0
    for (const stSet of fcStoresPerDate.values()) {
      if (stSet.size >= expectedFcStoresPerDay) fullyCoveredFcDays++
    }
    theoreticalPosFoodUsd = round2(theoreticalPosFoodUsd)
    theoreticalPosPackagingUsd = round2(theoreticalPosPackagingUsd)

    let bodegaFoodBilledStoreUsd = 0
    let bodegaFoodBilledCostUsd = 0
    const dailyOrderIdsSet = new Set<string>()
    const qbInvoicedDailyOrderIdsSet = new Set<string>()
    const foodLiquidsOrderIdsSet = new Set<string>()

    for (const ln of orderLineRows) {
      const ord = Array.isArray(ln.inventory_orders) ? ln.inventory_orders[0] : ln.inventory_orders
      if (!ord) continue
      const oDate = String(ord.order_date || '')
      if (oDate < startDate || oDate > endDate) continue
      const sId = Number(ord.store_id)
      if (!targetNumericIdSet.has(sId)) continue
      const iid = String(ln.inventory_item_id || '')
      const it = rawItemById.get(iid)
      if (!it) continue
      const oType = String(ord.order_type || 'daily').toLowerCase()
      if (!isFoodOrderLineForBridge({ id: iid, name: String(it.name || '') }, oType)) continue

      const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
      if (!Number.isFinite(qty) || qty <= 0) continue

      const storeLineUsd = computeNormalizedFoodLineStoreUsd({
        itemId: iid,
        qty,
        purchaseUnitCost: Number(it.purchase_unit_cost || 0),
        quantityPerUnit: Number(it.quantity_per_unit || 1),
      })
      const pKey = PROTEIN_ID_TO_KEY.get(iid)
      const isExt =
        externalSupplierIds.has(iid) ||
        EXTERNAL_DIRECT_SUPPLIER_ITEM_IDS.has(iid) ||
        it.sku === '251W' ||
        it.sku === '253W'
      const bodegaRatio = pKey ? (BODEGA_COST_RATIO_BY_PROTEIN[pKey] ?? 1 / 1.2) : isExt ? 1.0 : 0.9

      bodegaFoodBilledStoreUsd += storeLineUsd
      bodegaFoodBilledCostUsd += storeLineUsd * bodegaRatio

      if (oType === 'daily') {
        dailyOrderIdsSet.add(String(ord.id))
        if (ord.qb_invoice_id) qbInvoicedDailyOrderIdsSet.add(String(ord.id))
      } else if (oType === 'liquids') {
        foodLiquidsOrderIdsSet.add(String(ord.id))
      }
    }

    const measuredFoodOnly = measuredItems.filter((i) => i.category !== 'Packaging')
    const salsabarMeasured = measuredFoodOnly.filter((i) => i.measurement_mode === 'salsabar_benchmark')
    const meatsMeasured = measuredFoodOnly.filter((i) => i.is_meat)
    const posFoodMeasured = measuredFoodOnly.filter((i) => !i.is_meat && i.measurement_mode !== 'salsabar_benchmark')

    const salsabarBulkBaselineUsd = round2(salsabarMeasured.reduce((s, i) => s + i.theoretical_dollar, 0))
    const salsabarIncrementalUsd = round2(
      salsabarMeasured.reduce(
        (s, i) => s + Math.max(0, i.theoretical_dollar - (salsabarPosOverlapUsdByItemId.get(i.id) || 0)),
        0
      )
    )
    const measuredPhysicalFoodStoreUsd = round2(measuredFoodOnly.reduce((s, i) => s + i.actual_dollar, 0))
    const measuredPhysicalFoodBodegaUsd = round2(
      measuredFoodOnly.reduce((s, i) => {
        const ratio = i.actual_dollar > 0 && i.bodega_unit_cost && i.unit_cost > 0 ? i.bodega_unit_cost / i.unit_cost : 0.9
        return s + i.actual_dollar * ratio
      }, 0)
    )
    const measuredVarianceGrossLossStoreUsd = round2(
      measuredFoodOnly.reduce((s, i) => s + (i.dollar_loss > 0 ? i.dollar_loss : 0), 0)
    )
    const measuredVarianceNetStoreUsd = round2(measuredFoodOnly.reduce((s, i) => s + i.dollar_loss, 0))
    const measuredVarianceNetBodegaUsd = round2(
      measuredFoodOnly.reduce((s, i) => s + (i.bodega_dollar_loss ?? i.dollar_loss * 0.9), 0)
    )

    let coolerInventoryDeltaStoreUsd = 0
    for (const i of measuredFoodOnly) {
      const openU = Number(i.opening_count_units || 0)
      const endU = Number(i.ending_count_units || 0)
      const unitDollar = i.is_meat ? Number(i.bag_cost || 0) : Number(i.unit_cost || 0)
      coolerInventoryDeltaStoreUsd += (endU - openU) * unitDollar
    }
    coolerInventoryDeltaStoreUsd = round2(coolerInventoryDeltaStoreUsd)
    bodegaFoodBilledStoreUsd = round2(bodegaFoodBilledStoreUsd)
    bodegaFoodBilledCostUsd = round2(bodegaFoodBilledCostUsd)
    const impliedConsumedFromBodegaUsd = round2(bodegaFoodBilledStoreUsd - coolerInventoryDeltaStoreUsd)
    const pctOfSales = (v: number) => (totalNetSales > 0 ? round2((v / totalNetSales) * 100) : 0)

    const qboFoodCostBridge: QboFoodCostBridge = {
      netSalesUsd: totalNetSales,
      theoreticalPosFoodUsd,
      theoreticalPosFoodPct: pctOfSales(theoreticalPosFoodUsd),
      salsabarBulkBaselineUsd,
      salsabarBulkBaselinePct: pctOfSales(salsabarBulkBaselineUsd),
      salsabarIncrementalUsd,
      salsabarIncrementalPct: pctOfSales(salsabarIncrementalUsd),
      measuredPhysicalFoodStoreUsd,
      measuredPhysicalFoodBodegaUsd,
      measuredPhysicalFoodPct: pctOfSales(measuredPhysicalFoodStoreUsd),
      measuredVarianceGrossLossStoreUsd,
      measuredVarianceNetStoreUsd,
      measuredVarianceNetBodegaUsd,
      measuredVarianceNetPct: pctOfSales(measuredVarianceNetStoreUsd),
      bodegaFoodBilledStoreUsd,
      bodegaFoodBilledCostUsd,
      bodegaFoodBilledPct: pctOfSales(bodegaFoodBilledStoreUsd),
      bodegaFoodBilledCostPct: pctOfSales(bodegaFoodBilledCostUsd),
      coolerInventoryDeltaStoreUsd,
      impliedConsumedFromBodegaUsd,
      impliedConsumedFromBodegaPct: pctOfSales(impliedConsumedFromBodegaUsd),
      dailyOrdersCount: dailyOrderIdsSet.size,
      qbInvoicedDailyOrdersCount: qbInvoicedDailyOrderIdsSet.size,
      qbInvoicedPct: dailyOrderIdsSet.size > 0 ? Math.round((qbInvoicedDailyOrderIdsSet.size / dailyOrderIdsSet.size) * 100) : 0,
      foodLiquidsOrdersCount: foodLiquidsOrderIdsSet.size,
      measuredFoodItemsCount: measuredFoodOnly.length,
      meatsMeasuredCount: meatsMeasured.length,
      posFoodMeasuredCount: posFoodMeasured.length,
      salsabarMeasuredCount: salsabarMeasured.length,
    }

    // Puente Conciliatorio de Empaques & COGS (Viele & Sons telescópico con sobrantes + Orden de Líquidos no-food)
    // Estrictamente separado del Food Cost Puro y de Uniformes.
    let cogsBridge: CogsReconciliationBridge | null = null
    try {
      const singleStore = targetStores.length === 1 ? targetStores[0] : null
      const invCostMap = new Map<string, number>(
        (rawItems || []).map((it: any) => [String(it.id), Number(it.purchase_unit_cost || 0)])
      )
      cogsBridge = await computeCogsReconciliationBridge({
        supabase,
        startDate,
        endDate,
        storeIdNum: singleStore ? Number(singleStore.id) : null,
        storeExternalId: singleStore ? String(singleStore.external_id || '') || null : null,
        allowedStoreIds: allowedStoreIds ?? null,
        allowedStoreExternalIds: allowedStoreIds ? targetGuids : null,
        netSalesUsd: totalNetSales,
        theoreticalPosPackagingUsd: fcCacheLoaded ? theoreticalPosPackagingUsd : null,
        posPackagingCoveredDays: fcCacheLoaded ? fullyCoveredFcDays : null,
        inventoryCostById: invCostMap,
      })
    } catch (cogsErr) {
      console.warn('[VarianceAvT] cogsBridge computation warning (non-fatal):', cogsErr)
    }

    const dataQuality =
      measuredItems.length === 0
        ? 'unmeasured'
        : measuredItems.length === avtList.length
          ? 'real'
          : 'mixed'

    const message =
      measuredItems.length === 0
        ? endDate >= todayLA
          ? 'El conteo físico de cierre del día actual aún no se registra. Selecciona la ventana de 7 días cerrados (hasta ayer) para medir consumo físico real.'
          : 'No se encontraron ≥2 conteos físicos humanos en la ventana seleccionada para calcular balance de masas.'
        : undefined

    return {
      status: 200,
      body: {
        storeId,
        accessScope,
        allowedStoreIds: allowedStoreIds ?? null,
        scopedStores: scopedStoresList.map((s) => ({ id: s.id, name: s.name, external_id: s.external_id })),
        startDate,
        endDate,
        todayBusinessDateLA: todayLA,
        totalNetSales,
        totalTheoreticalDollar,
        allItemsTheoreticalDollar,
        totalActualDollar,
        totalDollarLoss,
        totalBodegaDollarLoss,
        netDollarVariance,
        overallEfficiencyPct,
        itemsCount: avtList.length,
        measuredItemsCount: measuredItems.length,
        unmeasuredItemsCount: avtList.length - measuredItems.length,
        asadaSpotlight: asadaItem,
        qboFoodCostBridge,
        cogsBridge,
        items: avtList,
        dataQuality,
        message,
      },
    }
}
