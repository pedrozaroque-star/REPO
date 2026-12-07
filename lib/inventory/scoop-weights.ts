/**
 * @module lib/inventory/scoop-weights
 * @description Fuente única de verdad (Single Source of Truth) para los pesos reales pesados en báscula digital
 *   de las cucharas volumétricas (scoops) de las 8 proteínas activas y los 2 acompañamientos principales
 *   (Arroz y Frijol Molido) en Tacos Gavilan, así como los rendimientos oficiales bolsa-a-cocido (`yieldPct`).
 *
 * @businessRules
 * - **Separación estricta entre Utensilio Volumétrico (`fl oz`) y Peso Real en Báscula (`oz` cocidas)**:
 *   * Las cucharas físicas en línea tienen grabado su volumen en onzas fluidas (`1.5 fl oz` para tacos/sopes/mulitas,
 *     `6 fl oz` para burritos/tortas/quesadillas/platos/nachos/arroz, `4 fl oz` para frijol molido).
 *   * El peso real cocido en onzas (`oz`) varía por densidad física de cada proteína y acompañamiento (calibración en vivo
 *     verificada en báscula digital):
 *     - Carne Asada (`009W`, 10 lb): `1.0 oz` taco / `3.8 oz` burrito / `7.6 oz` Meat Only / `50.5%` yield
 *     - Pollo (`015W`, 5 lb): `1.0 oz` taco / `4.0 oz` burrito / `8.0 oz` Meat Only / `66.25%` yield
 *     - Pastor (`010W`, 5 lb): `1.1 oz` taco / `4.5 oz` burrito / `9.0 oz` Meat Only / `60.0%` yield
 *     - Cabeza (`011W`, 2.5 lb): `1.3 oz` taco / `4.7 oz` burrito / `9.4 oz` Meat Only / `100.0%` yield
 *     - Lengua (`012W`, 2.5 lb): `1.2 oz` taco / `4.4 oz` burrito / `8.8 oz` Meat Only / `90.0%` yield
 *     - Carnitas (`320W`, 0.375 lb / 6 oz): `1.0 oz` taco / `4.2 oz` burrito / `8.4 oz` Meat Only / `70.0%` yield
 *     - Buche (`319W`, 0.375 lb / 6 oz): `1.1 oz` taco / `4.3 oz` burrito / `8.6 oz` Meat Only / `71.67%` yield
 *     - Chorizo (`321W`, 0.5 lb / 8 oz): `1.1 oz` taco / `4.4 oz` burrito / `8.8 oz` Meat Only / `55.0%` yield
 *   * Acompañamientos (pre-cocidos al vapor, `100%` yield):
 *     - Arroz (`020W`, cuchara `6 fl oz`): `4.6 oz` completa (Burritos, Platos, Taco Plate, Side Rice) / `2.3 oz` media.
 *     - Frijol Molido (`022W`, cuchara `4 fl oz`): `5.0 oz` completa (Burritos, Platos, Taco Plate) / `2.5 oz` media (Tortas y Sopes) /
 *       `10.0 oz` (`2` cucharas) + `6.0 oz` queso en `Burrito Beans & Cheese` / `10.0 oz` (`2` cucharas) + `4.6 oz` arroz en `Burrito Bean & Rice`.
 * - **Prohibido usar atajo `× 4`**:
 *   * La relación real `burritoOz / tacoOz` varía por proteína (`3.62×` en Cabeza hasta `4.20×` en Carnitas).
 *     Todas las métricas de porción promedio, exceso y rendimiento por bolsa DEBEN derivarse independientemente
 *     de `spec.tacoOz` y `spec.burritoOz`.
 * - **Excepciones fijas (NO basadas en cuchara)**:
 *   * `Huevos con Chorizo` / desayunos de Chorizo (`4 oz` crudos `type='raw'`), *Party Trays* (`lb`) y ventas por libra (`1/2/6/12 lb Meat`)
 *     conservan sus pesos exactos por libra/crudo sin escalado de cuchara.
 *
 * @dataFlow
 *   Módulo puro de TypeScript (seguro tanto en servidor/APIs/crons como en componentes `'use client'`) consumido por:
 *   `meat-allocation.ts`, `meat-dish-equivalence.ts`, `toast-meat-sold-resolver.ts`, `daily-order-consumption-engine.ts`,
 *   `executive-theoretical-vs-physical.ts`, APIs de Food Cost/Varianza/Meat Analysis, alertas/políticas/emails de porcionado,
 *   UI gerencial, Training SOP y TEG Assistant AI.
 *
 * @notes
 * - [2026-12-01] Creado como fuente canónica tras calibración real en báscula digital de las 8 carnes, Arroz y Frijol Molido.
 *   Todas las divisiones están protegidas contra `0`, `NaN` e `Infinity`.
 * - [2026-12-04] Recalibración oficial por nuevos cortes de carne en 5 proteínas principales (Asada `1.0/3.8/7.6`,
 *   Pollo `1.0/4.0/8.0`, Pastor `1.1/4.5/9.0`, Cabeza `1.3/4.7/9.4`, Lengua `1.2/4.4/8.8`) con sus tolerancias
 *   actualizadas; rendimientos (`yieldPct`), Carnitas, Buche, Chorizo, Arroz y Frijol Molido sin cambios.
 *   Nuevos rangos consolidados de 8 carnes: `1.5 fl oz` = `1.0–1.3 oz`, `3× Taco Plate` = `3.0–3.9 oz`,
 * - [2026-12-07] Calibración operacional de rendimiento bolsa-a-cocido para Carne Asada (`009W`): `51.88%` -> `50.5%`
 *   (`5 lb 0.8 oz` = `80.8 oz` cocidas por bolsa cruda de `10 lb`), absorbiendo `~2.2 oz` de merma real de plancha/tabla.
 *   `6 fl oz` = `3.8–4.7 oz`, `Meat Only (2×6 fl oz)` = `7.6–9.4 oz`.
 */

export type CalibratedProteinKey =
  | 'asada'
  | 'pollo'
  | 'pastor'
  | 'cabeza'
  | 'lengua'
  | 'carnitas'
  | 'buche'
  | 'chorizo'

export interface ProteinScoopSpec {
  key: CalibratedProteinKey
  sku: string
  inventoryItemId: string
  displayNameEs: string
  displayNameEn: string
  scoopStampSmall: '1.5 fl oz'
  scoopStampLarge: '6 fl oz'
  tacoOz: number // Real weighed cooked oz for 1.5 fl oz scoop
  burritoOz: number // Real weighed cooked oz for 6 fl oz scoop (Burrito/Torta/Quesadilla/Plato/Super Nachos)
  meatOnlyOz: number // 2 x burritoOz (Meat Only Burrito / Super Burrito)
  doradaDeltaOz: number // Extra cooked oz for Carne Dorada (~0.27x tacoOz, e.g. 0.30 oz)
  tacoToleranceOz: number // Alert tolerance above tacoOz (e.g. Math.max(0.05, round2(tacoOz * 0.05)))
  burritoToleranceOz: number // Alert tolerance above burritoOz (e.g. Math.max(0.15, round2(burritoOz * 0.05)))
  yieldPct: number // Real weighed bag-to-cooked yield %
  bagWeightLbs: number // Nominal DB pack lbs (10, 5, 2.5, 0.375, 0.5)
}

export const CALIBRATED_PROTEIN_SPECS: Record<CalibratedProteinKey, ProteinScoopSpec> = {
  asada: {
    key: 'asada',
    sku: '009W',
    inventoryItemId: 'fab9d589-8ae8-4381-87da-85f836068996',
    displayNameEs: 'Carne Asada',
    displayNameEn: 'Carne Asada',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.0,
    burritoOz: 3.8,
    meatOnlyOz: 7.6,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.05,
    burritoToleranceOz: 0.19,
    yieldPct: 50.5,
    bagWeightLbs: 10,
  },
  pollo: {
    key: 'pollo',
    sku: '015W',
    inventoryItemId: '4ea7ef9c-986e-4fc1-a363-7200ca558aab',
    displayNameEs: 'Pollo',
    displayNameEn: 'Chicken',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.0,
    burritoOz: 4.0,
    meatOnlyOz: 8.0,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.05,
    burritoToleranceOz: 0.2,
    yieldPct: 66.25,
    bagWeightLbs: 5,
  },
  pastor: {
    key: 'pastor',
    sku: '010W',
    inventoryItemId: 'ad7e3703-2701-4a05-aa97-77866c8c717e',
    displayNameEs: 'Pastor',
    displayNameEn: 'Al Pastor',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.1,
    burritoOz: 4.5,
    meatOnlyOz: 9.0,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.06,
    burritoToleranceOz: 0.23,
    yieldPct: 60.0,
    bagWeightLbs: 5,
  },
  cabeza: {
    key: 'cabeza',
    sku: '011W',
    inventoryItemId: '511e341b-ca42-44ed-89df-a4a84b51a619',
    displayNameEs: 'Cabeza',
    displayNameEn: 'Cabeza',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.3,
    burritoOz: 4.7,
    meatOnlyOz: 9.4,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.07,
    burritoToleranceOz: 0.24,
    yieldPct: 100.0,
    bagWeightLbs: 2.5,
  },
  lengua: {
    key: 'lengua',
    sku: '012W',
    inventoryItemId: '0fb87578-1185-41a9-a318-97428db20a5d',
    displayNameEs: 'Lengua',
    displayNameEn: 'Lengua',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.2,
    burritoOz: 4.4,
    meatOnlyOz: 8.8,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.06,
    burritoToleranceOz: 0.22,
    yieldPct: 90.0,
    bagWeightLbs: 2.5,
  },
  carnitas: {
    key: 'carnitas',
    sku: '320W',
    inventoryItemId: '14990e85-0d90-467c-ad9d-362e6ed4f1cd',
    displayNameEs: 'Carnitas',
    displayNameEn: 'Carnitas',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.0,
    burritoOz: 4.2,
    meatOnlyOz: 8.4,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.05,
    burritoToleranceOz: 0.21,
    yieldPct: 70.0,
    bagWeightLbs: 0.375,
  },
  buche: {
    key: 'buche',
    sku: '319W',
    inventoryItemId: 'baac1d41-3b80-4f80-acfc-7a19f46e03c2',
    displayNameEs: 'Buche',
    displayNameEn: 'Buche',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.1,
    burritoOz: 4.3,
    meatOnlyOz: 8.6,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.06,
    burritoToleranceOz: 0.22,
    yieldPct: 71.67,
    bagWeightLbs: 0.375,
  },
  chorizo: {
    key: 'chorizo',
    sku: '321W',
    inventoryItemId: '1e4c43b6-4e1b-4e51-8617-e127b89467f1',
    displayNameEs: 'Chorizo',
    displayNameEn: 'Chorizo',
    scoopStampSmall: '1.5 fl oz',
    scoopStampLarge: '6 fl oz',
    tacoOz: 1.1,
    burritoOz: 4.4,
    meatOnlyOz: 8.8,
    doradaDeltaOz: 0.3,
    tacoToleranceOz: 0.06,
    burritoToleranceOz: 0.22,
    yieldPct: 55.0,
    bagWeightLbs: 0.5,
  },
}

export const CALIBRATED_SIDE_SCOOPS = {
  arroz: {
    sku: '020W',
    inventoryItemId: 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562',
    scoopStamp: '6 fl oz',
    fullScoopOz: 4.6,
    halfScoopOz: 2.3,
    sideRiceOz: 4.6,
    yieldPct: 100.0,
  },
  frijolMolido: {
    sku: '022W',
    inventoryItemId: '557d9414-c769-4399-a6cc-15bb81cba85f',
    scoopStamp: '4 fl oz',
    fullScoopOz: 5.0,
    halfScoopOz: 2.5,
    tortaSopeOz: 2.5,
    burritoBeansCheeseOz: 10.0,
    burritoBeansCheeseCheeseOz: 6.0,
    burritoBeanRiceOz: 10.0,
    yieldPct: 100.0,
  },
} as const

export const DEFAULT_PROTEIN_SCOOP_SPEC: ProteinScoopSpec = CALIBRATED_PROTEIN_SPECS.asada

const PROTEIN_KEY_BY_UUID: Record<string, CalibratedProteinKey> = {
  [CALIBRATED_PROTEIN_SPECS.asada.inventoryItemId.toLowerCase()]: 'asada',
  [CALIBRATED_PROTEIN_SPECS.pollo.inventoryItemId.toLowerCase()]: 'pollo',
  [CALIBRATED_PROTEIN_SPECS.pastor.inventoryItemId.toLowerCase()]: 'pastor',
  [CALIBRATED_PROTEIN_SPECS.cabeza.inventoryItemId.toLowerCase()]: 'cabeza',
  [CALIBRATED_PROTEIN_SPECS.lengua.inventoryItemId.toLowerCase()]: 'lengua',
  [CALIBRATED_PROTEIN_SPECS.carnitas.inventoryItemId.toLowerCase()]: 'carnitas',
  [CALIBRATED_PROTEIN_SPECS.buche.inventoryItemId.toLowerCase()]: 'buche',
  [CALIBRATED_PROTEIN_SPECS.chorizo.inventoryItemId.toLowerCase()]: 'chorizo',
}

const PROTEIN_KEY_BY_SKU: Record<string, CalibratedProteinKey> = {
  '009w': 'asada',
  '015w': 'pollo',
  '010w': 'pastor',
  '011w': 'cabeza',
  '012w': 'lengua',
  '320w': 'carnitas',
  '319w': 'buche',
  '321w': 'chorizo',
}

const PROTEIN_NAME_PATTERNS: ReadonlyArray<readonly [CalibratedProteinKey, RegExp]> = [
  ['asada', /(?:^|[^a-z])(?:carne\s+asada|asada|asda|azada|aasada|asadaa|asadas)(?:$|[^a-z])/i],
  ['pollo', /(?:^|[^a-z])(?:pollo|chicken|pechuga)(?:$|[^a-z])/i],
  ['pastor', /(?:^|[^a-z])(?:al\s+pastor|pastor|pastro)(?:$|[^a-z])/i],
  ['cabeza', /(?:^|[^a-z])(?:cabeza|caveza|cabesa|cavesa|cbza)(?:$|[^a-z])/i],
  ['lengua', /(?:^|[^a-z])(?:lengua|beef\s+tongue|tongue)(?:$|[^a-z])/i],
  ['carnitas', /(?:^|[^a-z])(?:carnitas|carnita|carntas)(?:$|[^a-z])/i],
  ['buche', /(?:^|[^a-z])(?:buche)(?:$|[^a-z])/i],
  ['chorizo', /(?:^|[^a-z])(?:chorizo|choriso)(?:$|[^a-z])/i],
]

function round2(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.round(val * 100) / 100
}

function round4(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.round(val * 10000) / 10000
}

function normalizeForLookup(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/**
 * Resuelve de forma segura una `CalibratedProteinKey` a partir de clave de proteína (`'asada'`),
 * UUID de `inventory_items`, SKU (`'009W'`), o nombre en español/inglés (`'Carne Asada'`,
 * `'Chicken'`, `'Al Pastor'`, `'Carnitas 6 oz'`, `'Chorizo 8 oz'`, etc.).
 * Devuelve `null` si no corresponde a ninguna de las 8 proteínas activas.
 */
export function resolveProteinKeyFromAny(input?: string | null): CalibratedProteinKey | null {
  if (!input) return null
  const raw = String(input).trim()
  if (!raw) return null

  const lower = raw.toLowerCase()
  if (lower in CALIBRATED_PROTEIN_SPECS) {
    return lower as CalibratedProteinKey
  }
  if (lower in PROTEIN_KEY_BY_UUID) {
    return PROTEIN_KEY_BY_UUID[lower]
  }
  if (lower in PROTEIN_KEY_BY_SKU) {
    return PROTEIN_KEY_BY_SKU[lower]
  }

  const norm = normalizeForLookup(raw)
  if (!norm) return null
  if (norm in CALIBRATED_PROTEIN_SPECS) {
    return norm as CalibratedProteinKey
  }
  if (norm in PROTEIN_KEY_BY_SKU) {
    return PROTEIN_KEY_BY_SKU[norm]
  }

  const skuTokenMatch = norm.match(/\b(009w|015w|010w|011w|012w|320w|319w|321w)\b/i)
  if (skuTokenMatch) {
    const skuKey = PROTEIN_KEY_BY_SKU[skuTokenMatch[1].toLowerCase()]
    if (skuKey) return skuKey
  }

  for (const [key, rx] of PROTEIN_NAME_PATTERNS) {
    if (rx.test(norm)) {
      return key
    }
  }

  return null
}

/**
 * Obtiene la especificación calibrada completa (`ProteinScoopSpec`) para una proteína
 * por clave, UUID, SKU o nombre. Si no se reconoce, regresa `DEFAULT_PROTEIN_SCOOP_SPEC` (Carne Asada).
 */
export function getProteinScoopSpec(proteinOrItemIdOrName?: string | null): ProteinScoopSpec {
  const key = resolveProteinKeyFromAny(proteinOrItemIdOrName)
  return key ? CALIBRATED_PROTEIN_SPECS[key] : DEFAULT_PROTEIN_SCOOP_SPEC
}

/**
 * Calcula métricas reales de porcionado por proteína comparando onzas cocidas físicas vs. teóricas,
 * eliminando el atajo obsoleto `× 4` y protegiendo todas las divisiones contra `0`, `NaN` e `Infinity`.
 */
export function calcProteinPortionMetrics(args: {
  proteinOrId?: string | null
  physCookedOz: number
  theoCookedOz: number
}): {
  spec: ProteinScoopSpec
  tacoTargetOz: number
  burritoTargetOz: number
  actualAvgOzPerTaco: number
  actualAvgOzPerBurrito: number
  excessOzPerTaco: number
  excessOzPerBurrito: number
  equivTacos: number
  equivBurritos: number
} {
  const spec = getProteinScoopSpec(args.proteinOrId)
  const tacoTargetOz = spec.tacoOz
  const burritoTargetOz = spec.burritoOz

  const phys = Number.isFinite(args.physCookedOz) ? args.physCookedOz : 0
  const theo = Number.isFinite(args.theoCookedOz) ? args.theoCookedOz : 0
  const diffCookedOz = phys - theo

  const hasValidTheo = theo > 0
  const ratio = hasValidTheo ? phys / theo : 0

  const actualAvgOzPerTaco = hasValidTheo ? round2(tacoTargetOz * ratio) : 0
  const actualAvgOzPerBurrito = hasValidTheo ? round2(burritoTargetOz * ratio) : 0
  const excessOzPerTaco = hasValidTheo ? round2(actualAvgOzPerTaco - tacoTargetOz) : 0
  const excessOzPerBurrito = hasValidTheo ? round2(actualAvgOzPerBurrito - burritoTargetOz) : 0

  const equivTacos = tacoTargetOz > 0 ? round2(diffCookedOz / tacoTargetOz) : 0
  const equivBurritos = burritoTargetOz > 0 ? round2(diffCookedOz / burritoTargetOz) : 0

  return {
    spec,
    tacoTargetOz,
    burritoTargetOz,
    actualAvgOzPerTaco,
    actualAvgOzPerBurrito,
    excessOzPerTaco,
    excessOzPerBurrito,
    equivTacos,
    equivBurritos,
  }
}

/**
 * Calcula rendimiento físico cocido, número exacto de tacos/burritos por bolsa y costo tienda por porción
 * a partir del peso crudo de la bolsa, rendimiento porcentual (`yieldPct`, ej. `50.5`) y costo tienda por bolsa.
 */
export function calcProteinBagYieldMetrics(args: {
  proteinOrId?: string | null
  bagWeightLbs: number
  yieldPct: number
  bagCostStore: number
}): {
  spec: ProteinScoopSpec
  cookedLbsPerBag: number
  cookedOzPerBag: number
  tacosPerBag: number
  burritosPerBag: number
  tacoPortionCostStore: number
  burritoPortionCostStore: number
} {
  const spec = getProteinScoopSpec(args.proteinOrId)
  const safeBagWeightLbs = Number.isFinite(args.bagWeightLbs) && args.bagWeightLbs > 0 ? args.bagWeightLbs : 0
  const safeYieldPct = Number.isFinite(args.yieldPct) && args.yieldPct > 0 ? args.yieldPct : 0
  const safeBagCostStore = Number.isFinite(args.bagCostStore) && args.bagCostStore > 0 ? args.bagCostStore : 0

  const exactCookedLbsPerBag = safeBagWeightLbs * (safeYieldPct / 100)
  const exactCookedOzPerBag = exactCookedLbsPerBag * 16
  const costPerCookedOzStore = exactCookedOzPerBag > 0 ? safeBagCostStore / exactCookedOzPerBag : 0

  return {
    spec,
    cookedLbsPerBag: round2(exactCookedLbsPerBag),
    cookedOzPerBag: round2(exactCookedOzPerBag),
    tacosPerBag: spec.tacoOz > 0 ? round2(exactCookedOzPerBag / spec.tacoOz) : 0,
    burritosPerBag: spec.burritoOz > 0 ? round2(exactCookedOzPerBag / spec.burritoOz) : 0,
    tacoPortionCostStore: round4(costPerCookedOzStore * spec.tacoOz),
    burritoPortionCostStore: round4(costPerCookedOzStore * spec.burritoOz),
  }
}
