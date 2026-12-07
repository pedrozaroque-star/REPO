/**
 * @module lib/inventory/food-cost-item-scope
 * @description Clasificador canónico y fuente única de verdad para separar **Food Cost puro**
 *   (alimentos y bebidas de Orden Diaria + alimentos/bebidas de Orden Líquidos) frente a
 *   **COGS / Empaques / Químicos / Uniformes** (Viele & Sons y suministros no alimenticios de Líquidos).
 *
 * @businessRules
 *   - **Food Cost puro** incluye:
 *     1. Las 8 proteínas activas (`Carne Asada`, `Pastor`, `Pollo`, `Cabeza`, `Lengua`, `Chorizo`, `Carnitas`, `Buche`).
 *     2. Todos los alimentos y bebidas con receta POS de Orden Diaria (`Tortillas`, `Arroz`, `Frijol Molido`,
 *        `Quesos`, `Aguacate`, `Crema`, `Mayonesa`, `Teleras`, `Mulitas`, `Sopes`, `Milaneza`, `Jamón`, `Salchicha`,
 *        `Huevo`, `Papelito Para Torta`, etc.).
 *     3. Todos los alimentos y bebidas de Aguas/Salsabar/Granel (`Horchata`, `Jamaica`, `Tamarindo`, `Piña`,
 *        `Champurrado Mix`, `Salsa Roja/Verde`, `Packs 1.5 oz`, `Frijol Entero`, `Salsa Huevos Rancheros`,
 *        `Bolsa Mixta`, `Onion/Cil`, `Queso Tortas`, `Rajas`, `Onion Pepper Mix`, `Limas`) + los 6 insumos
 *        estrictamente alimenticios/bebidas de Orden Líquidos (`Viva Lard`, `Café de Olla`, `Café Regular`,
 *        `Café Descafeinado`, `Agua Gavilan`, `Agua Para Los Clientes`).
 *   - **Excluidos del Food Cost puro** (pertenecen a COGS / Empaques / Limpieza / Uniformes):
 *     * `Cover Para Taco`, `Gavilan Catering box`, `Galones Vacios`, bolsas plásticas (`Bolsa Agua Uber`,
 *       `11x20`, `16x20`, `Trash Bag`), químicos de limpieza (`Grill Bright`, `Pink Filter`, `Lemon Oil`,
 *       `Glass Cleaner`, `DermaClean`, `Hand Sanitizer`, `Graffiti Removal`), herramientas (`Mop`, `Pads`),
 *       papelería térmica (`Papel Termico`, `Thermal Label`), y uniformes (`Gorras`, `Apron`, `Hairnets`, `Face Mask`).
 *   - **`Papelito Para Torta` (`271W`)** SÍ es alimento (paquete pre-armado de ingredientes de torta, `$34.80 / 60 = $0.58/pza` `UnitPrice`),
 *     nunca debe clasificarse como empaque/papel.
 *
 * @dataFlow
 *   Consumido por `app/api/food-cost/variance-avt/route.ts` (#1 y #4) y
 *   `lib/inventory/sobrantes-other-shortages.ts` (#3).
 *
 * @notes
 *   - [2026-11-28] Creado para alinear el alcance Food Cost (Orden Diaria + alimentos de Orden Líquidos)
 *     separado estrictamente de COGS (Viele & Sons + empaques/químicos de Líquidos).
 */

import { isHistoricalMassBalanceItem } from '@/lib/inventory/historical-mass-balance'
import { EXTERNAL_TRACK_ONLY_ITEM_IDS } from '@/app/inventory/orders/utils'

export const PAPELITO_TORTA_ITEM_ID = 'fb83420e-8c32-4e85-a29d-e74de2055807'

/** UUIDs adicionales de postres externos / proveedor directo (Cheesecake / Whole Cheese Cake / Flan). */
export const EXTRA_EXTERNAL_TRACK_ONLY_ITEM_IDS = new Set<string>([
  'f8f776c5-3b8c-453e-8161-b49840823933', // Flan
  '8ba55664-5ca9-4886-8ac8-acf1fd070713', // 251W Cheesecake
  'df79c42c-7219-4563-8501-6acc1116238f', // 251W Cheese cake (duplicado legado)
  '2e53d7a5-67ff-4247-83cf-1d976650a9bf', // 253W Whole Cheese Cake
])

export function isExternalTrackOnlyFoodItem(item: { id?: string | null; name?: string | null }): boolean {
  const id = String(item.id || '').trim()
  if (id && (EXTERNAL_TRACK_ONLY_ITEM_IDS.has(id) || EXTRA_EXTERNAL_TRACK_ONLY_ITEM_IDS.has(id))) {
    return true
  }
  const norm = String(item.name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
  return /^(?:\d+[a-z]*\s+)?(?:whole\s+)?(?:flan|cheese\s*cake)$/.test(norm)
}

/** Únicos 6 insumos alimenticios / de bebida provenientes de `order_type = 'liquids'`. */
export const FOOD_ONLY_LIQUIDS_ITEM_IDS = new Set<string>([
  'cbb0ce87-dac0-4741-a4f1-f9d2911fcaf1', // Viva Lard (Manteca)
  '03acfdc6-fbdb-4a03-811a-88cfc1d421e5', // Cafe de olla
  '957aef69-a76b-454b-a558-944f9c1a4a51', // Cafe Regular
  '81b6c41f-8f00-4992-945d-271d861a57cf', // Cafe Descafeinado
  'd66c2fbf-4e83-45f1-b0c0-e9de57c6dbac', // Agua Gavilan
  '4013d253-c768-48d6-bed4-28750391f37f', // Agua Para Los Clientes
])

/** IDs explícitos de empaques, bolsas, químicos, papelería y uniformes que NO pertenecen al Food Cost puro. */
export const NON_FOOD_SUPPLY_ITEM_IDS = new Set<string>([
  'cb91a193-87fd-402b-88ca-f9cec8d15a25', // Cover Para Taco
  'b8572de9-d11a-4a3c-84eb-49ae0cb732bd', // Gavilan Catering box 231880
  '2fba5d5d-2af8-437d-8eae-844ed531dd8d', // Galones Vacios
  'ca13a575-146b-4c23-aa52-6ab2c167f437', // Bolsa Agua Uber 22oz
  '7e2e1676-7e76-40b4-936b-700e30d34fc8', // Bolsa Agua Uber 32oz
  '1d463a31-a8cd-4a67-9e26-4d085f50751a', // 11" x 20" 1.5 Mil Bag
  '47acd870-a62b-44a6-a70e-5e24d2222e62', // 16" x 20" 3 Mil Bag
  'd5f31600-81a1-40fc-bfe4-ca0bd3d81ba9', // Trash Bag Black
  '9943249c-9577-4dca-9893-0a7b267c51ef', // Trash Bag Blue
  '806cae6f-9cd6-4bed-abcb-17bbf353acc5', // Trash bag- office
  'ee30f2b1-3390-49b6-9600-bf9a4fd0dfc9', // Apron
  '7e28adca-dc25-4e23-b838-d933c2e36b6a', // Gorras Box NEGRA
  'c622f90d-798e-4964-a0b8-71a9fbff68a6', // Gorras BOX ROJAS
  '9adc16d3-5479-4942-a7d5-61d49396b29b', // Hairnets
  '7a2014c9-3170-461b-92a1-c73a85f34b46', // Face Mask
  '50135cf8-e583-4a4a-97ac-a135c09035fa', // Grill Bright
  'd765df19-0c9c-4804-85e7-b0a7605402e6', // Pink Filter Cleaner
  'cbc2c4ff-85ff-400d-9ee7-e68a0d4ad2ee', // Pink Filter Cleaner Drum
  'a62f31c5-be4b-461e-9fd8-166c1eca2fde', // Lemon Oil
  'd121b03b-4c90-4984-8275-41edd37c05b0', // Glass Cleaner
  'c16ab64d-15fa-415e-b823-65ea71c96862', // MG DermaClean
  '265c946f-3f89-4c0d-a855-6572c309c9a1', // Hand Sanitizer
  '54e3d262-c43d-4b34-95e8-197253a31832', // Graffiti Removal
  'f18e3b2c-0525-4de7-865a-ad5ba09c9883', // Blue Wetmop
  'f3c15d7c-0548-430b-bc2f-65b1f8fae4e5', // Mop Head Cotton
  '37ebdf29-20d6-4255-8f10-b942a0952edc', // Pads
  '18a13d63-25b9-4dff-ae3a-f51930ab9771', // Scotch Brite
  'dfa3a206-07b2-4ba3-8685-dacc1bb6b46d', // Papel Termico
  'f866ee4d-f47c-4094-aec0-7394aa95c5ae', // Thermal Label Rolls
])

const NON_FOOD_NAME_REGEX =
  /\b(?:trash\s*bags?|mil\s*bags?|bolsas?\s+agua\s+uber|cover\s+para\s+taco|catering\s+box(?:es)?|galones?\s+vacios?|aprons?|gorras?|camisas?|chamarras?|hairnets?|face\s*masks?|grill\s*bright|pink\s*filter|lemon\s*oil|glass\s*cleaner|dermaclean|sanitizers?|graffiti|wetmops?|mop\s+heads?|scotch\s*brite|\bpads?\b|papel\s*termico|thermal\s*labels?|containers?|clamshells?|forks?|tenedores?|spoons?|cucharas?|napkins?|servilletas?|foils?|aluminio|gloves?|guantes?|straws?|popotes?|seal2go|cups?|vasos?|lids?|tapas?|domos?|domes?|trays?|charolas?|wax\s*paper|papel\s*wax|towels?|toallas?|bleach|cloro|soaps?|jabon(?:es)?|detergents?|degreasers?|brooms?|escobas?|buckets?|cubetas?|printer\s*paper|(?:poly|t-?shirt|thank\s*you|produce)\s*bags?)\b/i

export function isNonFoodCogsOrSupplyItem(item: {
  id?: string | null
  name?: string | null
}): boolean {
  const id = String(item.id || '')
  if (id === PAPELITO_TORTA_ITEM_ID) return false
  if (NON_FOOD_SUPPLY_ITEM_IDS.has(id)) return true
  const norm = String(item.name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  return NON_FOOD_NAME_REGEX.test(norm)
}

/**
 * Devuelve `true` para los ~21 insumos de **alimentos y bebidas** de Aguas/Salsabar/Granel
 * que se miden contra su mediana histórica causal por cada $1,000 de venta neta.
 */
export function isPureFoodMassBalanceItem(item: {
  id: string
  name: string
}): boolean {
  if (isNonFoodCogsOrSupplyItem(item)) return false
  if (isExternalTrackOnlyFoodItem(item)) return false
  return isHistoricalMassBalanceItem(item) || FOOD_ONLY_LIQUIDS_ITEM_IDS.has(item.id)
}

/**
 * Determina si una línea de `inventory_orders` pertenece al **Food Cost puro de Bodega**
 * (excluyendo empaques/COGS, químicos de limpieza, uniformes y postres externos `TRACK_ONLY`).
 */
export function isFoodOrderLineForBridge(
  item: { id: string; name: string },
  orderType?: string | null
): boolean {
  const ot = String(orderType || 'daily').toLowerCase()
  if (ot === 'uniforms') return false
  if (isExternalTrackOnlyFoodItem(item)) return false
  if (isNonFoodCogsOrSupplyItem(item)) return false
  if (ot === 'liquids') return FOOD_ONLY_LIQUIDS_ITEM_IDS.has(item.id)
  return ot === 'daily'
}

/**
 * Normaliza el costo extendido de una línea de pedido/consumo de Bodega
 * (corrigiendo `Papelito Para Torta`, que se cuenta/pide en piezas individuales vs. caja de 60).
 */
export function computeNormalizedFoodLineStoreUsd(params: {
  itemId: string
  qty: number
  purchaseUnitCost: number
  quantityPerUnit?: number | null
}): number {
  const { itemId, qty, purchaseUnitCost, quantityPerUnit } = params
  if (!Number.isFinite(qty) || !Number.isFinite(purchaseUnitCost) || purchaseUnitCost <= 0) return 0
  if (itemId === PAPELITO_TORTA_ITEM_ID) {
    const qpu = Math.max(1, Number(quantityPerUnit || 60))
    return (qty / qpu) * purchaseUnitCost
  }
  return qty * purchaseUnitCost
}

/** Traducción limpia de nombres de insumos de Bodega para el correo en inglés de Estefani Duran. */
export function formatFoodItemNameEn(rawName: string): string {
  const n = String(rawName || '').trim()
  const lower = n
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

  if (lower.includes('carne asada')) return 'Carne Asada'
  if (lower.includes('pastor')) return 'Al Pastor'
  if (lower.includes('pollo')) return 'Chicken (Pollo)'
  if (lower.includes('cabeza')) return 'Beef Head (Cabeza)'
  if (lower.includes('lengua')) return 'Beef Tongue (Lengua)'
  if (lower.includes('chorizo')) return 'Chorizo'
  if (lower.includes('carnitas')) return 'Carnitas'
  if (lower.includes('buche')) return 'Buche'
  if (lower.includes('papelito para torta')) return 'Torta Prep Packs (Papelito)'
  if (lower.includes('frijol molido')) return 'Refried Beans (Frijol Molido)'
  if (lower.includes('frijol entero')) return 'Whole Beans (Frijol Entero)'
  if (lower.includes('arroz')) return 'Rice (Arroz)'
  if (lower.includes('bolsa aguacate')) return 'Avocado Bags (2 lb)'
  if (lower.includes('bolsa crema')) return 'Sour Cream Bags'
  if (lower.includes('bolsa mayonesa')) return 'Mayo Bags'
  if (lower.includes('queso rayado')) return 'Shredded Cheese (2 lb)'
  if (lower.includes('amarillo cheese')) return 'Nacho Cheese'
  if (lower.includes('queso cotija')) return 'Cotija Cheese'
  if (lower.includes('queso tortas')) return 'Queso Fresco (Tortas)'
  if (lower.includes('bolsa lima 5 lb')) return 'Limes (5 lb Bag)'
  if (lower.includes('lima bolsita')) return 'Lime Packs (210 ct)'
  if (lower.includes('1.5 oz salsa roja')) return '1.5 oz Red Salsa Packs'
  if (lower.includes('1.5 oz salsa verde')) return '1.5 oz Green Salsa Packs'
  if (lower.includes('salsa roja')) return 'Red Salsa (1 gal)'
  if (lower.includes('salsa verde')) return 'Green Salsa (1 gal)'
  if (lower.includes('salsa huevos rancheros')) return 'Huevos Rancheros Salsa'
  if (lower.includes('bolsa de mixta')) return '1 oz Mixta Packs'
  if (lower.includes('rajas con zanahoria')) return '2 oz Rajas Packs'
  if (lower.includes('rajas y zanahorias')) return 'Rajas & Carrots (Bulk)'
  if (lower.includes('onion/ cil') || lower.includes('onion/cil')) return 'Onion & Cilantro Mix (5 lb)'
  if (lower.includes('onion pepper')) return 'Onion Pepper Mix (5 lb)'
  if (lower.includes('champurrado')) return 'Champurrado Mix (1 gal)'
  if (lower.includes('horchata')) return 'Horchata (1 gal)'
  if (lower.includes('jamaica')) return 'Jamaica Concentrate (1 gal)'
  if (lower.includes('tamarindo')) return 'Tamarindo Concentrate (1 gal)'
  if (lower.includes('pina')) return 'Pineapple Concentrate (1 gal)'
  if (lower.includes('viva lard')) return 'Viva Lard (48 lb Case)'
  if (lower.includes('tortilla') && lower.includes('corn')) return 'Corn Tortillas (60 ct)'
  if (lower.includes('13') && lower.includes('flour')) return '13" Burrito Flour Tortillas'
  if (lower.includes('8 in') && lower.includes('tortilla')) return '8" Flour Tortillas'
  if (lower.includes('tortilla nachos')) return 'Nacho Chips'
  if (lower.includes('teleras')) return 'Teleras Bread (6 ct)'
  if (lower.includes('mulitas')) return 'Cheese Mulitas (12 ct)'
  if (lower.includes('quesadilla bodega')) return 'Bodega Quesadillas (12 ct)'
  if (lower.includes('milaneza')) return 'Milanesa (20 ct)'
  if (lower.includes('jamon')) return 'Ham Pack (2 lb)'
  if (lower.includes('huevo')) return 'Eggs (180 ct)'
  if (lower.includes('cafe de olla')) return 'Café de Olla (Case)'
  if (lower.includes('cafe regular')) return 'Regular Coffee (Case)'
  if (lower.includes('cafe descafeinado')) return 'Decaf Coffee (Case)'
  return n
}
