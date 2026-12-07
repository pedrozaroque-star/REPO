/**
 * @module lib/inventory/meat-allocation
 * @description Interpreta proteínas y modificadores de carne que Toast adjunta al nombre del producto,
 *   genera porciones cocidas exactas calibradas por proteína (`lib/inventory/scoop-weights.ts`) y exporta
 *   los pesos y rendimientos canónicos por bolsa de Bodega.
 * @businessRules
 *   - Si el ticket identifica varias carnes base (ej. `Half Pastor` en `Burrito Asada`), CADA proteína
 *     resuelve su propia porción calibrada de cuchara dividida equitativamente (`Asada 3.8/2 = 1.9 oz` +
 *     `Pastor 4.5/2 = 2.25 oz`); si no hay evidencia, la receta base no cambia.
 *   - Extra/Doble Carne genérica (`Double Meat`, `Extra Carne`) agrega una porción calibrada de la(s)
 *     proteína(s) base (`+spec.tacoOz` en tacos/sopes/mulitas, `+spec.burritoOz` en platillos mayores).
 *   - Extra/Doble de una proteína específica (`Extra Pastor`, `Doble Asada`, `Extra Carne Pastor`) conserva
 *     íntegra la porción base de la proteína principal y suma la porción calibrada de LA PROTEÍNA EXTRA
 *     (`extraSpec.tacoOz` o `extraSpec.burritoOz`, jamás el peso de la proteína base ni 50/50).
 *   - `Carne Dorada` en tacos usa `spec.tacoOz + spec.doradaDeltaOz` (`+0.3 oz` cocidas copeteadas por taco;
 *     en `Double/Extra Meat` suma además `+spec.tacoOz`).
 *   - `Side Order Carne` resuelve el `burritoOz` (cuchara `6 fl oz`) de la(s) proteína(s) elegida(s);
 *     las ventas por libra (`2 / 6 / 12 lb Meat`) se mantienen exactas en libras cocidas (`N × 16 oz`).
 *   - Pesos físicos reales por bolsa de Bodega (`MEAT_DEFAULT_BAG_LBS`) y rendimientos oficiales
 *     (`MEAT_COOKING_YIELDS`) se derivan 1:1 de `CALIBRATED_PROTEIN_SPECS` (`lib/inventory/scoop-weights.ts`).
 *   - Solo reemplaza ingredientes de carne; tortillas, arroz, frijoles, toppings y empaques permanecen intactos.
 *   - Tripa está descontinuada y nunca se infiere como proteína activa.
 * @dataFlow
 *   `lib/inventory/scoop-weights.ts` + PMIX item name + receta base → `parseProteinAllocation()` → consumo teórico / food cost / varianza AvT.
 * @notes
 *   - Una instrucción verbal que no fue capturada por Toast no puede rastrearse; entonces se conserva la proteína de la receta base.
 *   - [2026-11-23] Corregida combinación `Carne Dorada + Double/Extra Meat`, modificador `Extra <Proteína>`,
 *     y exportado `MEAT_DEFAULT_BAG_LBS` canónico.
 *   - [2026-12-01] Corregida expresión regular glotona en modificadores ponderados de carne por libra (`qtyRx`)
 *     y soporte `Double Meat` con botón de segunda proteína separado por coma.
 *   - [2026-12-01] Calibración real en báscula digital (`lib/inventory/scoop-weights.ts`):
 *     * `MEAT_COOKING_YIELDS` y `MEAT_DEFAULT_BAG_LBS` sincronizados con `CALIBRATED_PROTEIN_SPECS`.
 *     * `getDynamicMeatModifierSpec` ahora acepta `proteinKey?: string | null` para devolver pesos exactos por proteína.
 *     * Corregidos `Side Order Carne`, `Carne Dorada` (`spec.tacoOz + spec.doradaDeltaOz`) y cruces de proteínas
 *       en `Half Meat`, `Extra <Proteína>` y swaps para que cada proteína use su propio `tacoOz` / `burritoOz` / `meatOnlyOz`.
 *   - [2026-12-04] Recalibración oficial de 5 carnes por nuevos cortes (`lib/inventory/scoop-weights.ts`):
 *     rangos dinámicos de `getDynamicMeatModifierSpec` actualizados a `1.0–1.3 oz` (1.5 fl oz),
 *     `3.0–3.9 oz` (3× Taco Plate) y `3.8–4.7 oz` (6 fl oz).
 */

import {
  CALIBRATED_PROTEIN_SPECS,
  getProteinScoopSpec,
  resolveProteinKeyFromAny,
} from './scoop-weights'

export const ACTIVE_PROTEIN_IDS = {
  asada: CALIBRATED_PROTEIN_SPECS.asada.inventoryItemId,
  pastor: CALIBRATED_PROTEIN_SPECS.pastor.inventoryItemId,
  pollo: CALIBRATED_PROTEIN_SPECS.pollo.inventoryItemId,
  cabeza: CALIBRATED_PROTEIN_SPECS.cabeza.inventoryItemId,
  lengua: CALIBRATED_PROTEIN_SPECS.lengua.inventoryItemId,
  chorizo: CALIBRATED_PROTEIN_SPECS.chorizo.inventoryItemId,
  carnitas: CALIBRATED_PROTEIN_SPECS.carnitas.inventoryItemId,
  buche: CALIBRATED_PROTEIN_SPECS.buche.inventoryItemId,
} as const

export type ActiveProteinKey = keyof typeof ACTIVE_PROTEIN_IDS

export const ACTIVE_PROTEIN_LIST: Array<{ key: ActiveProteinKey; id: string; label: string }> = [
  { key: 'pollo', id: ACTIVE_PROTEIN_IDS.pollo, label: 'Pollo' },
  { key: 'pastor', id: ACTIVE_PROTEIN_IDS.pastor, label: 'Pastor' },
  { key: 'carnitas', id: ACTIVE_PROTEIN_IDS.carnitas, label: 'Carnitas' },
  { key: 'buche', id: ACTIVE_PROTEIN_IDS.buche, label: 'Buche' },
  { key: 'chorizo', id: ACTIVE_PROTEIN_IDS.chorizo, label: 'Chorizo' },
  { key: 'lengua', id: ACTIVE_PROTEIN_IDS.lengua, label: 'Lengua' },
  { key: 'asada', id: ACTIVE_PROTEIN_IDS.asada, label: 'Carne Asada' },
  { key: 'cabeza', id: ACTIVE_PROTEIN_IDS.cabeza, label: 'Cabeza' },
]

/**
 * GUIDs oficiales de modificadores genéricos de carne extra/doble cuya proteína
 * depende 100% de la carne capturada por la cajera en el platillo padre.
 */
export const DOUBLE_MEAT_MOD_GUIDS = new Set<string>([
  '3a2da1bd-2591-4913-988c-42c5f6f4ae21', // Double Meat ([Mod] Taco Plate Add Ons) -> +spec.tacoOz × 3 tacos
  '367f25a8-17bf-4415-adf7-2120240513b1', // Double Meat ([Mod] Plato Add Ons) -> +spec.burritoOz
  'c467971b-e4dd-48b8-852b-aa8440106735', // Extra Carne ([Mod] Plato Extras (In Store)) -> +spec.burritoOz
  '24f6b2aa-eaa4-4257-8097-4665254c1f3f', // Double Meat ([Mod] S.Nachos Extras (In Store)) -> +spec.burritoOz
  '1bffc1f3-86d4-4bf2-8121-ae628c2ac8cf', // Double Meat ([Mod] Super Nachos Add Ons) -> +spec.burritoOz
  '413eecd5-aa63-40b0-b9d5-f5aa7d9288f7', // Double Meat ([Mod] Sope Add Ons) -> +spec.tacoOz
  'f7200b40-6106-4310-8028-6b182973dd9c', // Double Carne 1.5 fl oz (In Store) ([Mod] Taco Extras (In Store)) -> +spec.tacoOz
])

export interface DynamicMeatModifierSpec {
  portionOz: number
  portionLabelEs: string
  portionLabelEn: string
  parentScopeEs: string
  parentScopeEn: string
}

/**
 * Identifica modificadores genéricos de carne extra/doble (sin carne fija en su nombre)
 * cuya proteína y costo real dependen de la carne elegida por el cliente y capturada por la cajera.
 * Cuando se pasa `proteinKey` (clave, UUID, SKU o nombre), resuelve el peso exacto calibrado en báscula
 * para esa proteína; si se omite, devuelve el peso base de referencia (Asada) y rango calibrado.
 */
export function getDynamicMeatModifierSpec(
  itemName?: string | null,
  groupName?: string | null,
  guid?: string | null,
  isModifier?: boolean | null,
  proteinKey?: string | null
): DynamicMeatModifierSpec | null {
  const cleanGuid = String(guid || '').trim().toLowerCase()
  const normName = String(itemName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
  const normGroup = String(groupName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

  const isKnownGuid = Boolean(cleanGuid && DOUBLE_MEAT_MOD_GUIDS.has(cleanGuid))
  const looksLikeGenericDoubleMod =
    Boolean(isModifier || normGroup.startsWith('[mod]')) &&
    /^(?:double|doble|extra)\s*(?:meat|carne)\b/.test(normName) &&
    !/(asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)/.test(normName)

  if (!isKnownGuid && !looksLikeGenericDoubleMod) return null

  const resolvedProteinKey = resolveProteinKeyFromAny(proteinKey)
  const spec = getProteinScoopSpec(resolvedProteinKey)

  if (cleanGuid === '3a2da1bd-2591-4913-988c-42c5f6f4ae21' || normGroup.includes('taco plate')) {
    const plateExtraOz = Math.round(spec.tacoOz * 3 * 100) / 100
    return {
      portionOz: plateExtraOz,
      portionLabelEs: resolvedProteinKey
        ? `+${plateExtraOz.toFixed(1)} oz cocidas (+${spec.tacoOz.toFixed(1)} oz × 3 tacos, cuchara ${spec.scoopStampSmall})`
        : '+3.0–3.9 oz cocidas (3 × cuchara 1.5 fl oz según carne)',
      portionLabelEn: resolvedProteinKey
        ? `+${plateExtraOz.toFixed(1)} oz cooked (+${spec.tacoOz.toFixed(1)} oz × 3 tacos, ${spec.scoopStampSmall} scoop)`
        : '+3.0–3.9 oz cooked (3 × 1.5 fl oz scoop by meat)',
      parentScopeEs: 'Taco Plate (hereda la carne de los 3 tacos capturados)',
      parentScopeEn: 'Taco Plate (inherits meat from the 3 rung-up tacos)',
    }
  }

  if (
    cleanGuid === 'f7200b40-6106-4310-8028-6b182973dd9c' ||
    cleanGuid === '413eecd5-aa63-40b0-b9d5-f5aa7d9288f7' ||
    normName.includes('1.5 oz') ||
    normName.includes('1.5 fl oz') ||
    /\b(taco|sope|mulita)\b/.test(normGroup)
  ) {
    return {
      portionOz: spec.tacoOz,
      portionLabelEs: resolvedProteinKey
        ? `+${spec.tacoOz.toFixed(1)} oz cocidas (cuchara ${spec.scoopStampSmall})`
        : '+1.0–1.3 oz cocidas (cuchara 1.5 fl oz según carne)',
      portionLabelEn: resolvedProteinKey
        ? `+${spec.tacoOz.toFixed(1)} oz cooked (${spec.scoopStampSmall} scoop)`
        : '+1.0–1.3 oz cooked (1.5 fl oz scoop by meat)',
      parentScopeEs: 'Taco / Sope / Mulita (hereda la carne capturada en el platillo)',
      parentScopeEn: 'Taco / Sope / Mulita (inherits meat rung up on the dish)',
    }
  }

  return {
    portionOz: spec.burritoOz,
    portionLabelEs: resolvedProteinKey
      ? `+${spec.burritoOz.toFixed(1)} oz cocidas (cuchara ${spec.scoopStampLarge})`
      : '+3.8–4.7 oz cocidas (cuchara 6 fl oz según carne)',
    portionLabelEn: resolvedProteinKey
      ? `+${spec.burritoOz.toFixed(1)} oz cooked (${spec.scoopStampLarge} scoop)`
      : '+3.8–4.7 oz cooked (6 fl oz scoop by meat)',
    parentScopeEs: 'Plato / Super Nachos / Burrito / Torta / Quesadilla (hereda la carne del platillo)',
    parentScopeEn: 'Plato / Super Nachos / Burrito / Torta / Quesadilla (inherits dish meat)',
  }
}

/**
 * Peso físico real en libras crudas por bolsa/paquete estándar entregado por La Bodega a sucursales.
 * Derivado 1:1 de `CALIBRATED_PROTEIN_SPECS` (`lib/inventory/scoop-weights.ts`).
 */
export const MEAT_DEFAULT_BAG_LBS: Record<ActiveProteinKey, number> = {
  asada: CALIBRATED_PROTEIN_SPECS.asada.bagWeightLbs,
  pastor: CALIBRATED_PROTEIN_SPECS.pastor.bagWeightLbs,
  pollo: CALIBRATED_PROTEIN_SPECS.pollo.bagWeightLbs,
  cabeza: CALIBRATED_PROTEIN_SPECS.cabeza.bagWeightLbs,
  lengua: CALIBRATED_PROTEIN_SPECS.lengua.bagWeightLbs,
  chorizo: CALIBRATED_PROTEIN_SPECS.chorizo.bagWeightLbs,
  buche: CALIBRATED_PROTEIN_SPECS.buche.bagWeightLbs,
  carnitas: CALIBRATED_PROTEIN_SPECS.carnitas.bagWeightLbs,
}

export const MEAT_DEFAULT_BAG_LBS_BY_ID: Record<string, number> = {
  [ACTIVE_PROTEIN_IDS.asada]: MEAT_DEFAULT_BAG_LBS.asada,
  [ACTIVE_PROTEIN_IDS.pastor]: MEAT_DEFAULT_BAG_LBS.pastor,
  [ACTIVE_PROTEIN_IDS.pollo]: MEAT_DEFAULT_BAG_LBS.pollo,
  [ACTIVE_PROTEIN_IDS.cabeza]: MEAT_DEFAULT_BAG_LBS.cabeza,
  [ACTIVE_PROTEIN_IDS.lengua]: MEAT_DEFAULT_BAG_LBS.lengua,
  [ACTIVE_PROTEIN_IDS.chorizo]: MEAT_DEFAULT_BAG_LBS.chorizo,
  [ACTIVE_PROTEIN_IDS.buche]: MEAT_DEFAULT_BAG_LBS.buche,
  [ACTIVE_PROTEIN_IDS.carnitas]: MEAT_DEFAULT_BAG_LBS.carnitas,
}

const proteinTerms: Record<ActiveProteinKey, string[]> = {
  asada: ['asada', 'asda', 'asad', 'azada', 'aasada', 'asadaa', 'asads', 'asadz', 'asdaa', 'asadas'],
  pastor: ['pastor', 'pastort', 'pasterr', 'pastro', 'pasyort'],
  pollo: ['pollo', 'chicken', 'poll', 'polko', 'connpollo', 'conpollo', 'pill'],
  cabeza: ['cabeza', 'caveza', 'cabesa', 'cavesa', 'cabza', 'cabezq', 'cabezaaa', 'cbza', 'cbz'],
  lengua: ['lengua', 'lngua', 'lenguan'],
  chorizo: ['chorizo', 'choriso'],
  carnitas: ['carnitas', 'carnita', 'carntas'],
  buche: ['buche'],
}

const strictProteinTerms: Record<ActiveProteinKey, string[]> = {
  asada: ['asada'],
  pastor: ['pastor'],
  pollo: ['pollo', 'chicken'],
  cabeza: ['cabeza'],
  lengua: ['lengua'],
  chorizo: ['chorizo'],
  carnitas: ['carnitas'],
  buche: ['buche'],
}

function hasTermWithLetterBoundary(haystack: string, term: string): boolean {
  return new RegExp(`(?:^|[^a-z])${term}(?:$|[^a-z])`, 'i').test(haystack)
}

export const VARIABLE_MEAT_MENU_GUIDS = new Set<string>([
  'ada1f576-a22b-469f-9042-ed1d5ddea10f', // Side Order Carne
  'ab5adddd-12bd-4871-b6a3-af1c590752b6', // 2 lb Meat
  '898d1dd3-a406-4bb7-a5c6-c27aa3f0f961', // 6 lb Meat
  '43fc20b5-0252-4847-bf66-e1dcdd5ad3a1', // 12 lb Meat
])

export type NonGrillSideProteinKind = 'milanesa' | 'jamon' | 'salchicha'

export function detectNonGrillSideProteinKind(rawText?: string | null): NonGrillSideProteinKind | null {
  const clean = normalized(String(rawText || ''))
  if (!clean) return null
  if (/(?:^|[^a-z])milane[sz]as?(?:$|[^a-z])/i.test(clean)) return 'milanesa'
  if (/(?:^|[^a-z])salchich(?:a|as|an)(?:$|[^a-z])/i.test(clean)) return 'salchicha'
  if (/(?:^|[^a-z])jamon(?:$|[^a-z])/i.test(clean)) return 'jamon'
  return null
}

export function isVariableMeatMenuItem(itemName?: string | null, guid?: string | null): boolean {
  const cleanGuid = String(guid || '').trim().toLowerCase()
  if (cleanGuid && VARIABLE_MEAT_MENU_GUIDS.has(cleanGuid)) return true
  const text = normalized(String(itemName || ''))
  const openIdx = text.indexOf('(')
  const basePart = (openIdx >= 0 ? text.slice(0, openIdx) : text).trim()
  return /side\s*(?:order\s*)?carne/.test(basePart) || /\b\d+\s*lb\s*meat\b/.test(basePart)
}

/**
 * Determina si una selección de `Side Order Carne` o `2 / 6 / 12 lb Meat` especificó explícitamente
 * el tipo de carne (cualquiera de las 8 carnes activas, sus variantes comunes de cajero, o milanesa/jamón/salchicha).
 * Devuelve `false` cuando la cajera cobró sin indicar proteína (ej. `"Side Order Carne"`, `"2 lb Meat"`, `"Side Order Carne (En Plato Negro)"`).
 */
export function hasExplicitMeatSpecification(itemName?: string | null, modifierTexts?: string[]): boolean {
  const combined = normalized([String(itemName || ''), ...(modifierTexts || [])].filter(Boolean).join(' '))
  if (!combined) return false
  if (detectNonGrillSideProteinKind(combined) !== null) return true

  for (const terms of Object.values(proteinTerms)) {
    if (terms.some((term) => hasTermWithLetterBoundary(combined, term))) {
      return true
    }
  }

  const openIdx = combined.indexOf('(')
  const modPart = openIdx >= 0 ? combined.slice(openIdx).trim() : ''
  if (/^\(\s*a\s*\)$/i.test(modPart)) return true
  if ((modifierTexts || []).some((m) => /^a$/i.test(String(m || '').trim()))) return true

  return false
}

const termToProteinId: Record<string, string> = {
  asada: ACTIVE_PROTEIN_IDS.asada,
  pastor: ACTIVE_PROTEIN_IDS.pastor,
  pollo: ACTIVE_PROTEIN_IDS.pollo,
  chicken: ACTIVE_PROTEIN_IDS.pollo,
  cabeza: ACTIVE_PROTEIN_IDS.cabeza,
  lengua: ACTIVE_PROTEIN_IDS.lengua,
  chorizo: ACTIVE_PROTEIN_IDS.chorizo,
  carnitas: ACTIVE_PROTEIN_IDS.carnitas,
  buche: ACTIVE_PROTEIN_IDS.buche,
}

export interface MeatRecipeIngredient {
  inventory_item_id: string
  quantity: number
  unit: string
  type?: string
}

export interface ProteinAllocation {
  portionsOz: Map<string, number>
  replacedBaseMeat: boolean
}

const normalized = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

const toOz = (quantity: number, unit: string) => {
  if (unit === 'lb') return quantity * 16
  return unit === 'oz' ? quantity : 0
}

const round4 = (val: number) => (Number.isFinite(val) ? Math.round(val * 10000) / 10000 : 0)

export const MEAT_COOKING_YIELDS: Record<keyof typeof ACTIVE_PROTEIN_IDS, number> = {
  asada: CALIBRATED_PROTEIN_SPECS.asada.yieldPct / 100,       // 50.5% rendimiento operacional calibrado bolsa-a-cocido (5 lb 0.8 oz = 80.8 oz)
  pastor: CALIBRATED_PROTEIN_SPECS.pastor.yieldPct / 100,     // 60.0% rendimiento real pesado bolsa-a-cocido
  pollo: CALIBRATED_PROTEIN_SPECS.pollo.yieldPct / 100,       // 66.25% rendimiento real pesado bolsa-a-cocido
  cabeza: CALIBRATED_PROTEIN_SPECS.cabeza.yieldPct / 100,     // 100.0% pre-cocida al vapor (bolsa 2.5 lb)
  lengua: CALIBRATED_PROTEIN_SPECS.lengua.yieldPct / 100,     // 90.0% pre-cocida al vapor (bolsa 2.5 lb)
  carnitas: CALIBRATED_PROTEIN_SPECS.carnitas.yieldPct / 100, // 70.0% bolsa 6 oz -> 4.2 oz caliente
  buche: CALIBRATED_PROTEIN_SPECS.buche.yieldPct / 100,       // 71.67% bolsa 6 oz -> 4.3 oz caliente
  chorizo: CALIBRATED_PROTEIN_SPECS.chorizo.yieldPct / 100,   // 55.0% bolsa 8 oz -> 4.4 oz cocido
}

/**
 * Convierte onzas de carne cocinada servida en el restaurante a libras crudas para descuento de inventario en Bodega.
 */
export function cookedOzToRawLbs(cookedOz: number, protein: keyof typeof ACTIVE_PROTEIN_IDS): number {
  const yieldFactor = MEAT_COOKING_YIELDS[protein] || 1.0
  const cookedLbs = cookedOz / 16
  return cookedLbs / yieldFactor
}

/**
 * Resuelve el peso estándar por bolsa (en lbs crudas) a partir de la clave de proteína, UUID de inventario o nombre del insumo.
 */
export function getMeatDefaultBagLbs(proteinOrItemId?: string | null, fallbackLbs = 10): number {
  if (!proteinOrItemId) return fallbackLbs
  const raw = String(proteinOrItemId).trim()
  if (raw in MEAT_DEFAULT_BAG_LBS_BY_ID) {
    return MEAT_DEFAULT_BAG_LBS_BY_ID[raw]
  }
  const clean = normalized(raw)
  if (clean in MEAT_DEFAULT_BAG_LBS) {
    return MEAT_DEFAULT_BAG_LBS[clean as ActiveProteinKey]
  }
  for (const [protein, terms] of Object.entries(proteinTerms)) {
    if (terms.some((term) => new RegExp(`\\b${term}\\b`, 'i').test(clean))) {
      return MEAT_DEFAULT_BAG_LBS[protein as ActiveProteinKey]
    }
  }
  return fallbackLbs
}

export function parseProteinAllocation(itemName: string, recipeIngredients: MeatRecipeIngredient[]): ProteinAllocation | null {
  const text = normalized(itemName)
  const baseMeats = recipeIngredients.filter(ingredient => Object.values(ACTIVE_PROTEIN_IDS).includes(ingredient.inventory_item_id as never))
  let baseTotalOz = baseMeats.reduce((sum, ingredient) => sum + toOz(Number(ingredient.quantity) || 0, ingredient.unit || 'oz'), 0)

  // Side Order Carne: 1 cuchara 6 fl oz de la proteína seleccionada (cada proteína resuelve su propio `burritoOz` abajo)
  if (baseTotalOz <= 0 && /side\s*(?:order\s*)?carne/.test(text)) {
    baseTotalOz = CALIBRATED_PROTEIN_SPECS.asada.burritoOz
  }

  // Carne individual por libra (Catering): confirmado por Carlos que en Toast ya es cocinada y pesada en báscula (NO scoop)
  if (baseTotalOz <= 0) {
    const lbMatch = text.match(/\b(\d+(?:\.\d+)?)\s*lbs?\s*meat\b/)
    if (lbMatch) {
      baseTotalOz = parseFloat(lbMatch[1]) * 16 // 2 lb = 32 oz, 6 lb = 96 oz, 12 lb = 192 oz
    }
  }

  // Fallback para platillos cárnicos cuyo GUID local/Delivery no existe en `public.recipes` ni en `toast_menu_items`
  // (ej. "Burrito Asada - Delivery", "Super Burrito Pollo", "Taco Pastor"): evita caer silenciosamente a 0 lbs.
  if (baseTotalOz <= 0) {
    const openIdxFallback = text.indexOf('(')
    const rawBaseFallback = (openIdxFallback >= 0 ? text.slice(0, openIdxFallback) : text).trim()
    const matchedBaseProt = (Object.entries(strictProteinTerms) as Array<[ActiveProteinKey, string[]]>)
      .find(([, terms]) => terms.some((term) => hasTermWithLetterBoundary(rawBaseFallback, term)))?.[0]
    if (matchedBaseProt) {
      const spec = CALIBRATED_PROTEIN_SPECS[matchedBaseProt]
      if (/^(?:asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)$/.test(rawBaseFallback)) {
        baseTotalOz = 16
      } else if (/\b(?:tacos?|sopes?|mulitas?)\b/.test(rawBaseFallback)) {
        baseTotalOz = spec.tacoOz
      } else if (/\b(?:meat\s*only|only\s*meat)\b/.test(rawBaseFallback)) {
        baseTotalOz = spec.meatOnlyOz
      } else if (/\b(?:burritos?|quesadillas?|tortas?|platos?|plates?|nachos?)\b/.test(rawBaseFallback)) {
        baseTotalOz = spec.burritoOz
      }
    }
  }

  if (baseTotalOz <= 0) return null

  // 1. Extraer modificadores explícitos de Extra/Doble con proteína específica
  //    ej. "Burrito Asada (Extra Pastor)", "Taco Asada (Extra Asada)", "Burrito Pollo (Doble Carne Pastor)"
  const explicitExtraRegex = /\b(?:extra|doble|double)(?:\s+(?:meat|carne))?(?:[\s:/-]+(?:de\s+)?)?(asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)\b/gi
  const explicitExtraProteinIds: string[] = []
  for (const match of text.matchAll(explicitExtraRegex)) {
    const pId = termToProteinId[match[1].toLowerCase()]
    if (pId) explicitExtraProteinIds.push(pId)
  }

  // Remover los fragmentos "Extra <Proteína>" antes de detectar la(s) proteína(s) base / Half Meat
  const remainingText = text.replace(explicitExtraRegex, ' ')
  const openParenIdx = remainingText.indexOf('(')
  const baseDishPart = (openParenIdx >= 0 ? remainingText.slice(0, openParenIdx) : remainingText).trim()
  const modPart = openParenIdx >= 0 ? remainingText.slice(openParenIdx) : ''

  const isSideOrderDish = /side\s*(?:order\s*)?carne/.test(baseDishPart)
  const isPoundMeatDish =
    /\b\d+(?:\.\d+)?\s*lbs?\s*(?:meat|carne|asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)\b/.test(baseDishPart) ||
    /^(?:asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)$/.test(baseDishPart)
  const isVariableMeatDish = isSideOrderDish || /\b\d+(?:\.\d+)?\s*lbs?\s*meat\b/.test(baseDishPart)

  const baseDishProteins = (Object.entries(strictProteinTerms) as Array<[ActiveProteinKey, string[]]>)
    .filter(([, terms]) => terms.some((term) => hasTermWithLetterBoundary(baseDishPart, term)))
    .map(([protein]) => ACTIVE_PROTEIN_IDS[protein])

  // Solo activar `Half Meat` cuando `half`/`mitad`/`1/2` acompañe a una proteína real —
  // jamás por "Cut in Half", "Half Flour/Corn", "Half Rice", "Half Beans" o "Half Salsa".
  const explicitHalfProteinRx =
    /(?:\b(?:half|mitad)\b|1\s*\/\s*2)\s*(?:de\s+|carne\s+|meat\s+)?(asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)\b/gi
  const explicitHalfProteinIds: string[] = []
  for (const m of modPart.matchAll(explicitHalfProteinRx)) {
    const key = m[1].toLowerCase().replace(/^al\s+/, '')
    const pId = termToProteinId[key]
    if (pId && !explicitHalfProteinIds.includes(pId)) explicitHalfProteinIds.push(pId)
  }
  const hasExplicitHalfNonGrill =
    /(?:\b(?:half|mitad)\b|1\s*\/\s*2)\s*(?:de\s+|carne\s+|meat\s+)?(?:milane[sz]as?|jamon|salchichas?)\b/i.test(modPart)
  const hasExplicitHalfMod = explicitHalfProteinIds.length > 0 || hasExplicitHalfNonGrill

  // Modificadores explícitos de exclusión total de carne ("No Meat", "Sin Carne", "Vegetariano")
  const hasNoMeatMod =
    /\b(?:no|sin)\s+(?:meat|carne)\b/i.test(modPart) ||
    (!isVariableMeatDish &&
      !hasExplicitHalfMod &&
      /\b(?:vegetariano|vegetarian|veggie|vegie)\b/i.test(modPart))
  const hasRemovedBaseMeatMod =
    !isVariableMeatDish &&
    !hasExplicitHalfMod &&
    baseDishProteins.length === 1 &&
    (Object.entries(strictProteinTerms) as Array<[ActiveProteinKey, string[]]>).some(
      ([protein, terms]) =>
        ACTIVE_PROTEIN_IDS[protein] === baseDishProteins[0] &&
        terms.some((term) => new RegExp(`\\b(?:no|sin)\\s+${term}\\b`, 'i').test(modPart))
    )

  if ((hasNoMeatMod || hasRemovedBaseMeatMod) && !hasExplicitHalfMod) {
    const portionsOz = new Map<string, number>()
    const isTacoPlateBaseEarly = /\b(?:taco\s*plates?|plates?\s*of\s*tacos?|platos?\s*de\s*tacos?)\b/i.test(baseDishPart)
    const isSmallEarly =
      !isPoundMeatDish &&
      !isSideOrderDish &&
      !isTacoPlateBaseEarly &&
      (baseTotalOz <= 1.6 || /\b(?:tacos?|sopes?|mulitas?)\b/i.test(baseDishPart))
    for (const extraProteinId of explicitExtraProteinIds) {
      const spec = getProteinScoopSpec(extraProteinId)
      const extraOz = isTacoPlateBaseEarly ? round4(spec.tacoOz * 3) : isSmallEarly ? spec.tacoOz : spec.burritoOz
      portionsOz.set(extraProteinId, round4((portionsOz.get(extraProteinId) || 0) + extraOz))
    }
    return { portionsOz, replacedBaseMeat: true }
  }

  // Ponderación explícita cuando cajeros escriben cantidades en Side Order / Carne por libra (ej. "3chorizo 1asada", "2 Asada 1 Pollo")
  const weightedBaseCounts = new Map<string, number>()
  if (isVariableMeatDish && modPart) {
    for (const [protein, terms] of Object.entries(proteinTerms) as Array<[ActiveProteinKey, string[]]>) {
      const termAlt = terms.join('|')
      // Lookahead final (?=$|[^a-z]) para NO consumir el espacio separador ante modificadores repetidos ("2 Pollo 2 Pollo 2 Asada")
      const qtyRx = new RegExp(`(?:^|[^a-z0-9])(\\d+)\\s*\\*?\\s*(?:${termAlt})(?=$|[^a-z])`, 'gi')
      for (const m of modPart.matchAll(qtyRx)) {
        const n = parseInt(m[1], 10)
        if (Number.isFinite(n) && n > 0 && n <= 20) {
          const pId = ACTIVE_PROTEIN_IDS[protein]
          weightedBaseCounts.set(pId, (weightedBaseCounts.get(pId) || 0) + n)
        }
      }
    }
  }

  let selectedBaseProteinIds: string[] = []
  if (isVariableMeatDish) {
    // Si es Side Order Carne (Milanesa / Jamon / Salchicha), NO descontar Carne Asada ni ninguna de las 8 carnes de parrilla
    if (detectNonGrillSideProteinKind(remainingText) !== null) {
      return { portionsOz: new Map<string, number>(), replacedBaseMeat: true }
    }

    const detectedVar = (Object.entries(proteinTerms) as Array<[ActiveProteinKey, string[]]>)
      .filter(([, terms]) => terms.some((term) => hasTermWithLetterBoundary(remainingText, term)))
      .map(([protein]) => ACTIVE_PROTEIN_IDS[protein])

    // Abreviatura frecuente de cajero: "Side Order Carne (A)" -> Asada
    if (detectedVar.length === 0 && /^\(\s*a\s*\)$/i.test(modPart.trim())) {
      detectedVar.push(ACTIVE_PROTEIN_IDS.asada)
    }

    selectedBaseProteinIds =
      detectedVar.length > 0
        ? Array.from(new Set(detectedVar))
        : baseMeats.length > 0
          ? baseMeats.map((ingredient) => ingredient.inventory_item_id)
          : [ACTIVE_PROTEIN_IDS.asada]
  } else if (explicitHalfProteinIds.length >= 2) {
    // Si el ticket especifica 2+ proteínas con `Half` explícito (ej. "Burrito Asada (Half Pollo, Half Pastor)"),
    // repartir exclusivamente entre esas proteínas elegidas (50/50 Pollo + Pastor), nunca 3 vías con la base.
    selectedBaseProteinIds = Array.from(new Set(explicitHalfProteinIds))
  } else if (explicitHalfProteinIds.length === 1) {
    const primaryBaseIds =
      baseDishProteins.length > 0
        ? baseDishProteins
        : baseMeats.length > 0
          ? baseMeats.map((ingredient) => ingredient.inventory_item_id)
          : []
    selectedBaseProteinIds = Array.from(new Set([...primaryBaseIds, ...explicitHalfProteinIds]))
  } else if (baseDishProteins.length > 0 && !hasExplicitHalfMod) {
    // Si el platillo ya nombra su proteína (ej. "Taco Asada") y NO hay modificador Half/Mitad de carne,
    // ignorar menciones en notas libres de empaque (ej. "Cut in Half, poner junto con el de Pastor")
    selectedBaseProteinIds = Array.from(new Set(baseDishProteins))
  } else {
    const detectedBase = (Object.entries(strictProteinTerms) as Array<[ActiveProteinKey, string[]]>)
      .filter(([, terms]) => terms.some((term) => hasTermWithLetterBoundary(remainingText, term)))
      .map(([protein]) => ACTIVE_PROTEIN_IDS[protein])
    selectedBaseProteinIds =
      detectedBase.length > 0
        ? Array.from(new Set(detectedBase))
        : baseMeats.length > 0
          ? baseMeats.map((ingredient) => ingredient.inventory_item_id)
          : [ACTIVE_PROTEIN_IDS.asada]
  }

  let hasGenericDouble = /\b(?:double\s*(?:meat|carne)|doble\s*(?:meat|carne)|extra\s*(?:meat|carne))\b/i.test(remainingText)

  // Cuando Toast separa el botón "Double Meat" y el botón de segunda proteína por coma
  // (ej. "Burrito Asada (Lengua, Double Meat, Sour Cream)"), asignar la porción extra a esa segunda proteína
  // en lugar de duplicar la proteína base. Solo acepta tokens exactos de proteína (no notas libres de empaque).
  if (hasGenericDouble && !isVariableMeatDish && !hasExplicitHalfMod && explicitExtraProteinIds.length === 0 && modPart) {
    const cleanModTokens = modPart
      .replace(/^\(|\)$/g, '')
      .split(',')
      .map((tok) => tok.replace(/\([^)]*\)/g, '').trim())
      .filter(Boolean)
    const doubleExtraProteins: string[] = []
    for (const tok of cleanModTokens) {
      const m = tok.match(/^(?:carne\s+)?(asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche)$/i)
      if (!m) continue
      const key = m[1].toLowerCase().replace(/^al\s+/, '')
      const pId = termToProteinId[key]
      if (pId) doubleExtraProteins.push(pId)
    }
    if (doubleExtraProteins.length > 0) {
      explicitExtraProteinIds.push(doubleExtraProteins[0])
      hasGenericDouble = false
    }
  }

  const isTacoPlateBase = /\b(?:taco\s*plates?|plates?\s*of\s*tacos?|platos?\s*de\s*tacos?)\b/i.test(baseDishPart)
  const isTacoDish = !isTacoPlateBase && /\btacos?\b/i.test(baseDishPart)
  const isCarneDorada = isTacoDish && /\bcarne\s*dorada\b/i.test(text)
  const hasHalfNonGrillSide = !isVariableMeatDish && hasExplicitHalfNonGrill
  const isMeatOnlyDish =
    !isPoundMeatDish &&
    (/\b(?:meat\s*only|only\s*meat)\b/i.test(baseDishPart) ||
      (!/\b(?:no|sin)\s+(?:meat\s*only|only\s*meat)\b/i.test(modPart) &&
        /\b(?:meat\s*only|only\s*meat)\b/i.test(modPart)))
  const isSmallScoopDish =
    !isPoundMeatDish &&
    !isMeatOnlyDish &&
    !isSideOrderDish &&
    !isTacoPlateBase &&
    (baseTotalOz <= 1.6 || /\b(?:tacos?|sopes?|mulitas?)\b/i.test(baseDishPart))
  const isBreakfastDish = /\bhuevos?\b/i.test(baseDishPart)

  const rawBaseProteinIds = new Set<string>(
    baseMeats
      .filter((ing) => String(ing.type || '').trim().toLowerCase() === 'raw')
      .map((ing) => ing.inventory_item_id)
  )

  const getExtraUnitOzForProtein = (proteinId: string): number => {
    const spec = getProteinScoopSpec(proteinId)
    const cookedExtra = isTacoPlateBase
      ? round4(spec.tacoOz * 3)
      : isSmallScoopDish
        ? spec.tacoOz
        : spec.burritoOz
    // Si la receta base de esa proteína está declarada como `'raw'` (ej. Huevos con Chorizo 4 oz crudo),
    // los callers aplicarán `type === 'raw'` al total devuelto en `portionsOz`: expresar el extra cocido
    // en onzas crudas equivalentes (`cookedExtra / yieldFactor`) evita subestimarlo ~30%.
    if (rawBaseProteinIds.has(proteinId) && spec.yieldPct > 0) {
      return round4(cookedExtra / (spec.yieldPct / 100))
    }
    return cookedExtra
  }

  const getBaseUnitOzForProtein = (proteinId: string): number => {
    const spec = getProteinScoopSpec(proteinId)
    if (isTacoPlateBase) return round4(spec.tacoOz * 3)
    if (isSmallScoopDish) return spec.tacoOz
    if (isMeatOnlyDish) return spec.meatOnlyOz
    if (isBreakfastDish && baseMeats.length === 1) {
      const baseSpec = getProteinScoopSpec(baseMeats[0].inventory_item_id)
      const baseIsRaw = rawBaseProteinIds.has(baseMeats[0].inventory_item_id)
      const baseCookedEquivOz = baseIsRaw ? baseTotalOz * (baseSpec.yieldPct / 100) : baseTotalOz
      if (baseCookedEquivOz > 0 && baseSpec.burritoOz > 0 && Math.abs(baseCookedEquivOz - baseSpec.burritoOz) > 0.25) {
        if (proteinId === baseMeats[0].inventory_item_id) return baseTotalOz
        return round4(spec.burritoOz * (baseCookedEquivOz / baseSpec.burritoOz))
      }
    }
    return spec.burritoOz
  }

  // Mitad y Mitad (Half Meat), swap entre proteínas o reparto proporcional en órdenes variables:
  // Cada proteína resuelve su PROPIO peso calibrado de cuchara (`tacoOz` / `burritoOz` / `meatOnlyOz`),
  // mientras que las órdenes pesadas por libra (`2 / 6 / 12 lb Meat`) conservan su peso exacto en libras.
  const portionsOz = new Map<string, number>()
  const totalWeightUnits = Array.from(weightedBaseCounts.values()).reduce((a, b) => a + b, 0)

  if (isPoundMeatDish) {
    if (weightedBaseCounts.size >= 2 && totalWeightUnits > 0) {
      for (const [proteinId, w] of weightedBaseCounts.entries()) {
        const shareOz = round4((baseTotalOz * w) / totalWeightUnits)
        portionsOz.set(proteinId, round4((portionsOz.get(proteinId) || 0) + shareOz))
      }
    } else {
      const perProteinOz = round4(baseTotalOz / selectedBaseProteinIds.length)
      for (const proteinId of selectedBaseProteinIds) {
        const extra = hasGenericDouble ? getExtraUnitOzForProtein(proteinId) / selectedBaseProteinIds.length : 0
        portionsOz.set(proteinId, round4((portionsOz.get(proteinId) || 0) + perProteinOz + extra))
      }
    }
  } else if (isSideOrderDish && weightedBaseCounts.size >= 2 && totalWeightUnits > 0) {
    for (const [proteinId, w] of weightedBaseCounts.entries()) {
      const spec = getProteinScoopSpec(proteinId)
      const share = w / totalWeightUnits
      const unitOz = hasGenericDouble ? spec.burritoOz * 2 : spec.burritoOz
      portionsOz.set(proteinId, round4((portionsOz.get(proteinId) || 0) + unitOz * share))
    }
  } else {
    const isUnmodifiedSingleDbBase =
      !isSideOrderDish &&
      !isMeatOnlyDish &&
      selectedBaseProteinIds.length === 1 &&
      baseMeats.length === 1 &&
      selectedBaseProteinIds[0] === baseMeats[0].inventory_item_id

    for (const proteinId of selectedBaseProteinIds) {
      const spec = getProteinScoopSpec(proteinId)
      let baseForProtein: number
      if (isCarneDorada && isSmallScoopDish) {
        baseForProtein = round4(spec.tacoOz + spec.doradaDeltaOz)
      } else if (isUnmodifiedSingleDbBase && baseTotalOz > 0) {
        baseForProtein = baseTotalOz
      } else {
        baseForProtein = getBaseUnitOzForProtein(proteinId)
      }

      const withDouble = hasGenericDouble
        ? round4(baseForProtein + getExtraUnitOzForProtein(proteinId))
        : baseForProtein
      const effectiveForProtein = round4(
        (hasHalfNonGrillSide ? withDouble * 0.5 : withDouble) / selectedBaseProteinIds.length
      )
      portionsOz.set(proteinId, round4((portionsOz.get(proteinId) || 0) + effectiveForProtein))
    }
  }

  // Sumar porciones de Extra/Doble con proteína específica usando el peso calibrado de LA PROTEÍNA EXTRA
  for (const extraProteinId of explicitExtraProteinIds) {
    const extraOz = getExtraUnitOzForProtein(extraProteinId)
    portionsOz.set(extraProteinId, round4((portionsOz.get(extraProteinId) || 0) + extraOz))
  }

  return { portionsOz, replacedBaseMeat: true }
}
