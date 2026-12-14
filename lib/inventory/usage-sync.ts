/**
 * @module lib/inventory/usage-sync
 * @description Motor de sincronización y cálculo de consumo teórico diario por ingrediente.
 *   Toma las ventas registradas en Toast POS (PMIX), las cruza con las recetas estándar
 *   y las recetas virtuales de Party Trays (banquetes), aplica conversiones de unidad y
 *   factores de rendimiento (yield %), y guarda el consumo teórico desglosado por producto
 *   en la tabla `inventory_usage_log`.
 *
 * @businessRules
 *   - El consumo se calcula a nivel de ingrediente básico de inventario (`inventory_item_id`).
 *   - Party Trays (15-20, 20-25, 25-30, 30-40 personas): Se parsean dinámicamente sus insumos
 *     (carnes, arroz, frijol, tortillas, salsas, acompañantes, aguas y desechables).
 *   - Modificadores "Half Meat" (media porción): ajustan -50% carne primaria, +50% carne sustituta.
 *   - Rendimiento por cocción (`yield_percent`): Convierte de plated (cocido) a raw (crudo).
 *   - Salsa de 20 oz sin color explícito: 10 oz roja y 10 oz verde, según confirmación operativa;
 *     galones de agua y Party Trays conservan su asignación histórica de sabor.
 *   - Persistencia: Upsert en la tabla `inventory_usage_log` por (`store_id`, `business_date`, `inventory_item_id`).
 *
 * @dataFlow
 *   Toast PMIX (`pmix_daily_cache`) → Recetas (Standard + Virtual) → Conversión de Unidades
 *   → inventory_usage_log (Supabase)
 *
 * @notes
 *   - [2026-09-09] BUGFIX: Corregido error en fallback de caché donde se consultaba la columna inexistente 'pmix_data' en lugar de 'items'.
 *   - [2026-09-26] El 50/50 de salsa de 20 oz reemplaza solo el fallback de esa venta; no altera sabores explícitos ni el de aguas.
 *     Corregida comparación case-insensitive del nombre exacto: antes omitía ambas salsas y solo contabilizaba empaques.
 *   - [2026-09-27] Unificación con motor determinista de CODEX (calculateDailyOrderConsumption):
 *     Asegura paridad exacta de recetas, rendimientos de carne (Asada 61.5%, Pastor 61.5%, etc.)
 *     y ensamblajes (Taco Plate, Burritos, Mulitas, Teleras, Party Trays) para todos los insumos de bodega.
 *   - [2026-11-17] Sincronizadas charolas de aluminio por componente (`getPartyTrayFoodTrayAllocation` según
 *     `docs/Party Tray Instructions.pdf`: `25-30` usa `2 × RC1150+RL970` + `1 × RC1174+RL990`; `15-20` usa `3 × RC1150+RL970`)
 *     y anclados UUIDs canónicos de `DX900GE` (`6,000 pzas/CS`) y `358_9604BT` (`8 in` harina).
 *   - [2026-11-23] FIX CRÍTICO Stage A & Paginación: (1) Resolución real de nombres de modificadores desde `toast_menu_items`
 *     (`guid -> name`) con conteo agrupado `quantity` y fallback parentético para sub-tacos de `Taco Plate`;
 *     (2) Tickets sintéticos agrupados por canal real `diningOptionName: p.group_name || 'To Go'` en vez de `'Take Out'` fijo;
 *     (3) Paginación `.range()` en catálogos y filtro de empaque por canal en Stage B sin inflación `qtySold²`.
 *   - [2026-11-30] Paridad de fallback Drive-Thru → Takeout en modificadores Stage B (`modHasExplicitDt` validado contra `inventoryItemsMap`).
 *   - [2026-12-02] Corrección `P0-4` (`storeNumericId: Number(dbStoreId)` elimina multiplicación 15× en Cajas Catering `231880`),
 *     integración oficial de empaques de Party Trays + `254W Galones Vacios` vía `calculateDailyOrderConsumption` (eliminando código muerto
 *     `getPartyTrayVirtualRecipe`), corrección Stage B (sin tope `qtySold` en modificadores que rompía 3× en Taco Plate, exclusión de empaques
 *     `cogs_*` en sub-tacos y respeto a `coreHandledItemIds` / `step18ProcessedKeys`), y actualización de `updated_at` + poda segura
 *     post-upsert de ítems huérfanos en `inventory_usage_log`.
 *   - [2026-12-14] Pasado el 6.º parámetro `inventoryItemId` a `calculateInventoryUsage(...)` en Stage B (`item.id`, `modItem.id`,
 *     `waxItem.id`, `boxItem.id`) para que `271W Papelito Para Torta` jamás se divida entre `60`, y preservado el `guid` oficial
 *     de `modGuidCounts` al cruzar tokens parentéticos en Stage A (`Con Lechuga (In Store)` `c347ef71...`).
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { getProductMix, ProductMixItem } from '@/lib/toast-pmix'
import { calculateRawUsage, calculateInventoryUsage } from './conversions'
import { InventoryItem } from '@/types/inventory'
import {
  isPartyTrayMenuItem,
  PARTY_TRAY_EMPTY_GALLON_ITEM_ID,
} from './party-tray-guidelines'
import {
  fetchExtraDeliveryCateringBoxesByStore,
  PARTY_TRAY_CATERING_BOX_ITEM_ID,
} from './delivery-catering-boxes-cogs'
import { calculateHistoricalAllocation, type HistoricalOrder } from './historical-allocation'
import { calculateDailyOrderConsumption, type RawToastTicket } from './daily-order-consumption-engine'
import { isPmixCacheRowFinalized } from './pmix-cache-reader'
import { getBusinessDateLA } from './food-cost-sales-resolver'
import { isTacoPlateMenuItem } from './meat-dish-equivalence'
import { getHistoricalMeatBagLbs } from './toast-meat-sold-resolver'
import { MEAT_DEFAULT_BAG_LBS, type ActiveProteinKey } from './meat-allocation'

export interface DailyUsageSummary {
  inventoryItemId: string
  itemName: string
  theoreticalUsage: number
  unitType: string
}

/** GUIDs canónicos y alternos de sub-tacos dentro de Taco Plate (cuyo empaque individual NO debe duplicar el plato). */
const SUB_TACO_MOD_GUIDS = new Set<string>([
  '6141b8b8-8707-4632-a837-81cfccffc0e6', // Taco Asada
  'a29735c2-48a6-4f65-86c1-e2f27614f718', // Taco Pastor
  '87bbf158-caf5-4d15-b747-d8af3185c802', // Taco Pollo
  '2073726e-5ec6-417d-a6d2-ae367e663c04', // Taco Cabeza
  '24d8b7d3-a261-42a3-bdbb-d44345d51548', // Taco Lengua
  'f6c84203-de05-485b-b1db-c80ff297d211', // Taco Chorizo
  '51886888-6e37-477b-8147-9741c7145d0b', // Taco Carnitas
  'f97a828f-18d0-48aa-ad0d-2b26d0ff59a1', // Taco Buche
  '7b591175-fa2c-455a-83cf-2627cd11fcad', // Taco Vegetariano
  '805f478f-ccde-4f29-9382-cf2fbd52fb81', // Taco Asada (Taco Plate mod)
  'b269208e-224e-4d32-b6b6-b5348a4e60e6', // Taco Pastor (Taco Plate mod)
  'cf155144-c32d-4e59-a8de-2df89174e5af', // Taco Pollo (Taco Plate mod)
  '7a6f5b1f-0ae1-4f32-b12b-db59a4f7ae2b', // Taco Cabeza (Taco Plate mod)
  'd2cc407f-0e92-4fd3-8dcd-2b9f80e95ef9', // Taco Lengua (Taco Plate mod)
  '8d294851-8467-4f2f-8516-3a257a8dc303', // Taco Chorizo (Taco Plate mod)
  '1bf17785-6d16-453f-b456-4ba6db53ad32', // Taco Carnitas (Taco Plate mod)
  '51e161dc-41cb-4c5c-a3a4-4b16f936bbad', // Taco Buche (Taco Plate mod)
  '5bcb26d6-53ee-4c9c-9f72-bf66faba53bd', // Taco Vegetariano (Taco Plate mod)
])

/**
 * Recetas variables de productos vendidos por volumen: galones de agua y salsa de 20 oz.
 * El sabor explícito de Toast prevalece; si falta, se aplica la misma asignación histórica local.
 */
export function getVariableFlavorVirtualRecipe(
  itemName: string,
  itemsMap: Map<string, InventoryItem>,
  historicalOrders: HistoricalOrder[],
  businessDate: string,
): { itemId: string; qty: number; unit: string }[] {
  const normalizedName = itemName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const findBySku = (sku: string) => Array.from(itemsMap.values()).find(item =>
    (item as InventoryItem & { sku?: string }).sku === sku
  ) || null
  const findExact = (name: string) => Array.from(itemsMap.values()).find(item => item.name.toLowerCase() === name.toLowerCase()) || null
  const findByName = (name: string) => Array.from(itemsMap.values()).find(item => item.name.toLowerCase().includes(name)) || null
  const allocate = (candidates: { item: InventoryItem; terms: string[] }[], total: number, missingFlavor: 'historical' | 'equal' = 'historical') => {
    const selected = candidates.filter(candidate => candidate.terms.some(term => normalizedName.includes(term)))
    const portions = selected.length > 0
      ? selected.map(({ item }) => [item, 1 / selected.length] as const)
      : candidates.map(({ item }) => [item, missingFlavor === 'equal' ? 1 / candidates.length : calculateHistoricalAllocation(historicalOrders, candidates.map(candidate => candidate.item.id), businessDate).shares.get(item.id) || 0] as const)
    return portions.filter(([, share]) => share > 0).map(([item, share]) => ({ itemId: item.id, qty: total * share, unit: 'gal' }))
  }

  const isWaterGallon = (normalizedName.includes('gallon agua') || normalizedName.includes('gallon de agua')) &&
    !normalizedName.includes('party tray') && !normalizedName.includes('fiesta platter')
  if (isWaterGallon) {
    const flavors = [
      { terms: ['tamarindo'], item: findExact('Tamarindo Concentrate') || findByName('tamarindo') },
      { terms: ['horchata'], item: findExact('Horchata') || findByName('horchata') },
      { terms: ['jamaica'], item: findExact('Jamaica Concentrate') || findByName('jamaica') },
      { terms: ['pina'], item: findExact('Piña Concentrate') || findByName('piña') || findByName('pina') },
    ]
    const candidates = flavors.flatMap(({ item, terms }) => item ? [{ item, terms }] : [])
    const ingredients = allocate(candidates, 1)
    const gallonEmpty = findByName('galones vacios')
    if (gallonEmpty) ingredients.push({ itemId: gallonEmpty.id, qty: 1, unit: 'pza' })
    return ingredients
  }

  const isTwentyOzSalsa = /(?:20\s*oz.*salsa|salsa.*20\s*oz)/.test(normalizedName)
  if (isTwentyOzSalsa) {
    const salsas = [
      { terms: ['roja', 'red'], item: findExact('Salsa Roja') },
      { terms: ['verde', 'green'], item: findExact('Salsa Verde') },
    ]
    const candidates = salsas.flatMap(({ item, terms }) => item ? [{ item, terms }] : [])
    const ingredients = allocate(candidates, 20 / 128, 'equal')
    for (const sku of ['RC478', '709DO', 'ELTSBALA']) {
      const item = findBySku(sku)
      if (item) ingredients.push({ itemId: item.id, qty: 1, unit: 'pza' })
    }
    return ingredients
  }

  return []
}

interface UsageSyncStaticCatalog {
  expiresAt: number
  inventoryItemsData: any[]
  recipesData: any[]
  toastMenuItemsData: { guid: string; name: string }[]
}

const USAGE_SYNC_CATALOG_TTL_MS = 5 * 60 * 1000
let usageSyncCatalogCache: UsageSyncStaticCatalog | null = null
let usageSyncCatalogInFlight: Promise<UsageSyncStaticCatalog> | null = null

async function fetchAllUsageRows<T = any>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
  pageSize = 1000,
  maxPages = 50
): Promise<T[]> {
  const rows: T[] = []
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize
    const { data, error } = await buildQuery(offset, offset + pageSize - 1)
    if (error) throw error
    if (!data || data.length === 0) break
    rows.push(...data)
    if (data.length < pageSize) break
  }
  return rows
}

async function getUsageSyncStaticCatalog(supabase: any): Promise<UsageSyncStaticCatalog> {
  if (usageSyncCatalogCache && usageSyncCatalogCache.expiresAt > Date.now()) {
    return usageSyncCatalogCache
  }
  if (usageSyncCatalogInFlight) {
    return usageSyncCatalogInFlight
  }
  const loader = (async () => {
    const [inventoryItemsData, recipesData, toastMenuItemsData] = await Promise.all([
      fetchAllUsageRows((from, to) =>
        supabase
          .from('inventory_items')
          .select('id, sku, name, unit_type, purchase_unit_cost, quantity_per_unit, yield_percent, unit_measure, order_rounding_rule, excel_reference')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllUsageRows((from, to) =>
        supabase
          .from('recipes')
          .select('id, toast_menu_item_guid, inventory_item_id, quantity, unit, type')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllUsageRows<{ guid: string; name: string }>((from, to) =>
        supabase
          .from('toast_menu_items')
          .select('guid, name')
          .order('guid', { ascending: true })
          .range(from, to)
      ).catch((menuErr: any) => {
        console.warn(`[UsageSync] No se pudo cargar toast_menu_items completo: ${menuErr?.message}`)
        return [] as { guid: string; name: string }[]
      }),
    ])
    const built: UsageSyncStaticCatalog = {
      expiresAt: Date.now() + USAGE_SYNC_CATALOG_TTL_MS,
      inventoryItemsData,
      recipesData,
      toastMenuItemsData,
    }
    usageSyncCatalogCache = built
    return built
  })()
  usageSyncCatalogInFlight = loader
  try {
    return await loader
  } finally {
    if (usageSyncCatalogInFlight === loader) {
      usageSyncCatalogInFlight = null
    }
  }
}

/**
 * Calcula y sincroniza el consumo teórico diario por ingrediente en `inventory_usage_log`
 */
export async function syncDailyInventoryUsage(
  storeIdInput: string,
  businessDate: string
): Promise<DailyUsageSummary[]> {
  const supabase = await getSupabaseAdminClient()
  const rawStoreInput = String(storeIdInput || '').trim()
  if (!rawStoreInput) return []

  // Resolve store record to get both numeric ID (dbStoreId) and Toast external_id (sin interpolación .or)
  const isNumeric = /^\d+$/.test(rawStoreInput)
  const storeQuery = supabase.from('stores').select('id, external_id')
  const { data: storeObj } = isNumeric
    ? await storeQuery.eq('id', Number(rawStoreInput)).maybeSingle()
    : await storeQuery.eq('external_id', rawStoreInput).maybeSingle()

  if (!storeObj?.id || !storeObj?.external_id) {
    console.warn(`[UsageSync] Sucursal no encontrada para storeIdInput="${rawStoreInput}"`)
    return []
  }

  const numericStoreId = Number(storeObj.id)
  if (!Number.isInteger(numericStoreId) || numericStoreId <= 0) {
    console.warn(`[UsageSync] ID numérico de sucursal inválido para storeIdInput="${rawStoreInput}"`)
    return []
  }
  const dbStoreId = String(numericStoreId)
  const toastExternalId = String(storeObj.external_id)

  console.log(`[UsageSync] Sync de consumo teórico para tienda ID:${dbStoreId} (Toast:${toastExternalId}) en fecha ${businessDate}`)

  // 1. Obtener PMIX de Toast para el día (usando toastExternalId)
  let pmixItems: ProductMixItem[] = []
  try {
    pmixItems = await getProductMix({ storeId: toastExternalId, startDate: businessDate, endDate: businessDate, bundleModifiers: true })
  } catch (err) {
    console.error(`[UsageSync] Error al obtener PMIX de Toast:`, err)
    // Intentar leer de cache ÚNICAMENTE si la fila ya está finalizada tras las 06:00 AM LA (evita sobrescribir con snapshots intradía)
    const { data: cacheRow } = await supabase
      .from('pmix_daily_cache')
      .select('items, updated_at')
      .eq('store_id', toastExternalId)
      .eq('business_date', businessDate)
      .maybeSingle()

    const todayLa = getBusinessDateLA()
    if (cacheRow?.items && isPmixCacheRowFinalized(businessDate, cacheRow.updated_at, todayLa)) {
      if (Array.isArray(cacheRow.items)) {
        pmixItems = cacheRow.items
      } else if (typeof cacheRow.items === 'string') {
        try {
          const parsed = JSON.parse(cacheRow.items)
          pmixItems = Array.isArray(parsed) ? parsed : []
        } catch {
          pmixItems = []
        }
      }
    } else if (cacheRow?.items) {
      console.warn(
        `[UsageSync] Caché PMIX descartada por no estar finalizada (${businessDate}, updated_at=${cacheRow.updated_at}) — abortando para no corromper inventory_usage_log.`
      )
    }
  }

  if (pmixItems.length === 0) {
    console.log(`[UsageSync] No se encontraron datos PMIX para tienda ${dbStoreId} el ${businessDate}`)
    return []
  }

  // 2. Obtener catálogos maestros desde caché TTL de 5 min (evita re-escanear 3 tablas 15×/día)
  const { inventoryItemsData, recipesData, toastMenuItemsData } = await getUsageSyncStaticCatalog(supabase)

  const inventoryItemsMap = new Map<string, InventoryItem>(
    inventoryItemsData.map(i => [i.id, i as unknown as InventoryItem])
  )

  const menuItemNameMap = new Map<string, string>()
  for (const mi of toastMenuItemsData) {
    if (mi.guid && mi.name) {
      menuItemNameMap.set(mi.guid, mi.name.trim())
    }
  }

  // Agrupar recetas por toast_menu_item_guid
  const recipeMap = new Map<string, any[]>()
  for (const r of (recipesData || [])) {
    if (!recipeMap.has(r.toast_menu_item_guid)) {
      recipeMap.set(r.toast_menu_item_guid, [])
    }
    recipeMap.get(r.toast_menu_item_guid)!.push(r)
  }

  // 4. Acumular consumo teórico utilizando el Motor Determinista de CODEX (Bodega Staples + Party Trays completos)
  const usageAccumulator = new Map<string, number>()
  const codexHandledItemIds = new Set<string>()
  const codexStep18ProcessedKeys = new Set<string>()

  // A) Ejecutar el Motor Determinista de CODEX agrupando por canal real (`diningOptionName`) y nombres reales de modificadores
  const normalizeModText = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
  try {
    const channelGroups = new Map<string, ProductMixItem[]>()
    for (const p of pmixItems) {
      if ((Number(p.quantity) || 0) <= 0) continue
      const diningOptionName = (p.group_name && p.group_name !== 'Uncategorized') ? p.group_name : 'To Go'
      if (!channelGroups.has(diningOptionName)) {
        channelGroups.set(diningOptionName, [])
      }
      channelGroups.get(diningOptionName)!.push(p)
    }

    const synthesizedTickets: RawToastTicket[] = []
    let channelIdx = 0
    for (const [diningOptionName, channelItems] of channelGroups.entries()) {
      channelIdx++
      synthesizedTickets.push({
        orderGuid: `pmix-${businessDate}-${channelIdx}`,
        businessDate,
        diningOptionName,
        deliveryService: /uber|doordash|door\s*dash|grubhub|grub\s*hub|postmates/i.test(diningOptionName) ? diningOptionName : undefined,
        selections: channelItems.map(p => {
          const sQty = Number(p.quantity) || 0
          const modGuidCounts = new Map<string, number>()
          for (const g of (p.modifier_guids || [])) {
            if (g) modGuidCounts.set(g, (modGuidCounts.get(g) || 0) + 1)
          }

          const resolvedMods: { guid?: string; name: string; quantity: number }[] = []
          const resolvedNormSet = new Set<string>()
          const baseMenuName = menuItemNameMap.get(p.guid)
          const baseNorm = baseMenuName ? normalizeModText(baseMenuName) : ''
          let resolvedSelName = baseMenuName || p.name
          // Preservar rango explícito (15-20 / 20-25 / 25-30 / 30-40 People) en Party Trays cuando baseMenuName lo omite
          const sizeMatch = String(p.name || '').match(/\b(?:15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40)\s*(?:people|personas)\b/i)
          if (sizeMatch && !/\d+\s*-\s*\d+\s*(?:people|personas)/i.test(resolvedSelName)) {
            resolvedSelName = `${resolvedSelName} (${sizeMatch[0]})`
          }

          // 1. Extraer tokens parentéticos de `p.name` (1× por orden en PMIX bundleModifiers)
          const parenTokenCounts = new Map<string, { raw: string; count: number }>()
          const cleanForParen = String(p.name || '').replace(/\(\s*in\s+store\s*\)/gi, '')
          for (const m of cleanForParen.matchAll(/\(([^)]+)\)/g)) {
            const groupContent = m[1].trim()
            if (baseNorm && baseNorm.includes(normalizeModText(`(${groupContent})`))) continue
            for (const rawTok of groupContent.split(',')) {
              const tok = rawTok.trim()
              const tokNorm = normalizeModText(tok)
              if (!tok || !tokNorm || tokNorm === 'in store' || /^\d+\s*-\s*\d+\s*(?:people|personas)$/.test(tokNorm)) continue
              const prev = parenTokenCounts.get(tokNorm) || { raw: tok, count: 0 }
              prev.count += 1
              parenTokenCounts.set(tokNorm, prev)
            }
          }

          // En Taco Plate, `p.name` deduplica sub-tacos repetidos (ej. "Taco Plate (Taco Asada)" con 3× Asada -> count=1),
          // mientras `modifier_guids` conserva las cantidades reales (`3 * sQty` o `2*sQty + 1*sQty`).
          // Priorizar `modGuidCounts` para sub-tacos en Taco Plate para NO perder el 100% de la carne en CODEX!
          const isTacoPlateSel = isTacoPlateMenuItem(resolvedSelName) || isTacoPlateMenuItem(p.name)
          const isSubTacoToken = (txtNorm: string) =>
            /taco\s+(?:asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche|vegetar|veggie|vegie|tripa)/.test(txtNorm)

          const modGuidTacoEntries: Array<{ guid: string; name: string; norm: string; count: number }> = []
          if (isTacoPlateSel) {
            for (const [guid, count] of modGuidCounts.entries()) {
              const modName = menuItemNameMap.get(guid)
              if (!modName) continue
              const cleanMod = modName.replace(/\(\s*in\s+store\s*\)/gi, '').trim()
              const normMod = normalizeModText(cleanMod)
              if (SUB_TACO_MOD_GUIDS.has(guid) || isSubTacoToken(normMod)) {
                modGuidTacoEntries.push({ guid, name: cleanMod, norm: normMod, count })
              }
            }
          }
          const modGuidTacoSum = modGuidTacoEntries.reduce((sum, e) => sum + e.count, 0)
          const useModGuidsForTacoPlate = isTacoPlateSel && modGuidTacoEntries.length > 0 && modGuidTacoSum > 0

          if (useModGuidsForTacoPlate) {
            const scaleToExact3 =
              Math.abs(modGuidTacoSum - 3 * sQty) < 1e-9 || Math.abs(modGuidTacoSum - 3) < 1e-9
                ? 1
                : (3 * sQty) / modGuidTacoSum
            for (const entry of modGuidTacoEntries) {
              resolvedMods.push({ guid: entry.guid, name: entry.name, quantity: entry.count * scaleToExact3 })
              resolvedNormSet.add(entry.norm)
            }
          }

          const modGuidCandidatesByNorm = new Map<string, Array<{ guid: string; name: string; count: number }>>()
          for (const [guid, count] of modGuidCounts.entries()) {
            const modName = menuItemNameMap.get(guid)
            if (!modName) continue
            const normMod = normalizeModText(modName.replace(/\(\s*in\s+store\s*\)/gi, ''))
            const arr = modGuidCandidatesByNorm.get(normMod) || []
            arr.push({ guid, name: modName, count })
            modGuidCandidatesByNorm.set(normMod, arr)
          }

          const parenTacoEntries: Array<[string, { raw: string; count: number }]> = []
          for (const [tokNorm, info] of parenTokenCounts.entries()) {
            if (isTacoPlateSel && isSubTacoToken(tokNorm)) {
              if (!useModGuidsForTacoPlate) parenTacoEntries.push([tokNorm, info])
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
              resolvedMods.push({ name: info.raw, quantity: info.count * sQty })
            }
            resolvedNormSet.add(tokNorm)
          }

          // Fallback para Taco Plate sin modifier_guids mapeados: escalar los tokens parentéticos exactamente a `3 * sQty`
          if (isTacoPlateSel && !useModGuidsForTacoPlate && parenTacoEntries.length > 0) {
            const parenTacoSum = parenTacoEntries.reduce((sum, [, info]) => sum + info.count, 0)
            const scaleParen = parenTacoSum > 0 ? (3 * sQty) / parenTacoSum : sQty
            for (const [tokNorm, { raw, count }] of parenTacoEntries) {
              resolvedMods.push({ name: raw, quantity: count * scaleParen })
              resolvedNormSet.add(tokNorm)
            }
          }

          // 2. Respaldo desde `modifier_guids` únicamente para modificadores que no estaban ya resueltos
          for (const [guid, count] of modGuidCounts.entries()) {
            const modName = menuItemNameMap.get(guid)
            if (modName) {
              const normMod = normalizeModText(modName.replace(/\(\s*in\s+store\s*\)/gi, ''))
              if (resolvedNormSet.has(normMod) || resolvedNormSet.has(normalizeModText(modName))) continue
              resolvedMods.push({ guid, name: modName, quantity: count })
              resolvedNormSet.add(normMod)
            }
          }

          const grossSalesNum = Number(p.gross_sales)
          const netSalesNum = Number(p.net_sales)
          const fallbackTotalSales =
            Number.isFinite(grossSalesNum) && grossSalesNum > 0
              ? grossSalesNum
              : Number.isFinite(netSalesNum) && netSalesNum > 0
                ? netSalesNum
                : 0
          const unitPrice =
            Number(p.unit_price) > 0
              ? Number(p.unit_price)
              : sQty > 0
                ? fallbackTotalSales / sQty
                : 0

          return {
            guid: p.guid,
            name: resolvedSelName,
            price: unitPrice,
            quantity: sQty,
            modifiers: resolvedMods,
          }
        }),
      })
    }

    const historicalBagSizes: Record<string, number> = {}
    for (const pk of Object.keys(MEAT_DEFAULT_BAG_LBS) as ActiveProteinKey[]) {
      historicalBagSizes[pk] = getHistoricalMeatBagLbs(pk, businessDate, MEAT_DEFAULT_BAG_LBS[pk])
    }

    const codexOutput = calculateDailyOrderConsumption(
      numericStoreId,
      businessDate,
      synthesizedTickets,
      (recipesData || []) as any,
      (inventoryItemsData || []) as any,
      historicalBagSizes
    )

    for (const [, res] of codexOutput.itemConsumption.entries()) {
      if (res.totalCalculatedUsage > 0) {
        usageAccumulator.set(res.inventoryItemId, res.totalCalculatedUsage)
      }
    }
    if (codexOutput.coreHandledItemIds) {
      for (const id of codexOutput.coreHandledItemIds) {
        codexHandledItemIds.add(id)
      }
    } else {
      for (const [, res] of codexOutput.itemConsumption.entries()) {
        if (res.totalCalculatedUsage > 0) codexHandledItemIds.add(res.inventoryItemId)
      }
    }
    if (codexOutput.step18ProcessedKeys) {
      for (const key of codexOutput.step18ProcessedKeys) {
        codexStep18ProcessedKeys.add(key)
      }
    }
  } catch (err: any) {
    console.error(`[UsageSync] Error ejecutando motor CODEX:`, err?.message || err)
  }

  // B) Fallback para empaques 4 canales y recetas directas no cubiertas por CODEX
  const {
    applyBurritoCutInHalfFoilReduction,
    computeBurritoCutInHalfContext,
    getBurritoCutInHalfWaxQtyPerUnit,
    resolveCogsTypeForDiningOption,
    resolvePackagingChannel,
    WAX_EL1254_ITEM_ID,
  } = await import('@/lib/inventory/recipe-channels')
  const matchesChannelType = (recipeType: string, groupName?: string, recipeHasExplicitDt?: boolean) => {
    const normalizedType = String(recipeType || '').trim().toLowerCase()
    if (!normalizedType || !normalizedType.startsWith('cogs_')) return true
    const resolved = resolveCogsTypeForDiningOption(groupName)
    const effective = resolved === 'cogs_drive_thru' && !recipeHasExplicitDt ? 'cogs_takeout' : resolved
    return normalizedType === effective
  }

  for (const pmixItem of pmixItems) {
    const qtySold = pmixItem.quantity || 0
    if (qtySold <= 0) continue

    // Party Trays / Fiesta Platters ya emitieron el 100% de alimentos, 254W Galones Vacios y empaques en CODEX Paso 1
    if (isPartyTrayMenuItem(pmixItem.name, pmixItem.guid)) continue

    const pmixDiningOption =
      pmixItem.group_name && pmixItem.group_name !== 'Uncategorized' ? pmixItem.group_name : 'To Go'
    const pmixPkgChannel = resolvePackagingChannel({
      diningOption: pmixDiningOption,
      deliveryService: /uber|doordash|grubhub|postmates/i.test(pmixDiningOption) ? pmixDiningOption : undefined,
    })
    const isStep18Handled = Boolean(
      pmixItem.guid && codexStep18ProcessedKeys.has(`${pmixItem.guid}::${pmixPkgChannel}`)
    )

    const burritoCut = computeBurritoCutInHalfContext({
      itemName: pmixItem.name,
      quantity: qtySold,
      modifierGuids: pmixItem.modifier_guids,
      menuItemNameByGuid: menuItemNameMap,
      hasModifierWaxCogs: (g) => {
        const mIngs = recipeMap.get(g) || []
        const mHasDt = mIngs.some(
          (x: any) =>
            String(x.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
            inventoryItemsMap.has(x.inventory_item_id)
        )
        return mIngs.some(
          (x: any) =>
            x.inventory_item_id === WAX_EL1254_ITEM_ID &&
            String(x.type || '').trim().toLowerCase().startsWith('cogs_') &&
            matchesChannelType(x.type || 'food', pmixItem.group_name, mHasDt)
        )
      },
    })

    const dbIngredients = recipeMap.get(pmixItem.guid)
    if (dbIngredients && dbIngredients.length > 0) {
      const recipeHasExplicitDt = dbIngredients.some(
        (x: any) =>
          String(x.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
          inventoryItemsMap.has(x.inventory_item_id)
      )
      const effectiveDbIngredients =
        burritoCut.cutInHalfShare > 0
          ? applyBurritoCutInHalfFoilReduction(dbIngredients, burritoCut.cutInHalfShare)
          : dbIngredients
      for (const ing of effectiveDbIngredients) {
        const recipeType = String(ing.type || 'food').trim().toLowerCase()
        const isCogsLine = recipeType.startsWith('cogs_')
        if (!isCogsLine && codexHandledItemIds.has(ing.inventory_item_id)) continue
        if (isCogsLine && isStep18Handled) continue
        if (
          ing.inventory_item_id === PARTY_TRAY_EMPTY_GALLON_ITEM_ID &&
          codexHandledItemIds.has(PARTY_TRAY_EMPTY_GALLON_ITEM_ID)
        ) {
          continue
        }

        if (!matchesChannelType(recipeType, pmixItem.group_name, recipeHasExplicitDt)) continue

        const item = inventoryItemsMap.get(ing.inventory_item_id)
        if (!item) continue

        const ingQty = Number(ing.quantity) || 0
        const rawUsage = calculateRawUsage(
          ingQty,
          ing.unit || 'oz',
          item.yield_percent || 100,
          recipeType
        )

        const itemUsage = calculateInventoryUsage(
          rawUsage.quantity * qtySold,
          rawUsage.unit,
          item.unit_type || 'pza',
          item.quantity_per_unit,
          item.unit_measure,
          item.id
        )

        const current = usageAccumulator.get(item.id) || 0
        usageAccumulator.set(item.id, current + itemUsage)
      }
    }

    // Modificadores para items no cubiertos por CODEX (`modifier_guids` ya viene pre-escalado por Toast):
    // NO topar a `qtySold` (rompía 3× en Taco Plate), normalizar sub-tacos a <= 3 * qtySold y excluir empaques de sub-tacos.
    if (Array.isArray(pmixItem.modifier_guids) && pmixItem.modifier_guids.length > 0) {
      const isTacoPlateItem = /^\s*taco\s*plate\b/i.test(String(pmixItem.name || ''))
      const modCounts = new Map<string, number>()
      for (const g of pmixItem.modifier_guids) {
        if (g) modCounts.set(g, (modCounts.get(g) || 0) + 1)
      }
      const isSubTacoMod = (guid: string) =>
        isTacoPlateItem &&
        (SUB_TACO_MOD_GUIDS.has(guid) || /^taco\s+/i.test(String(menuItemNameMap.get(guid) || '').trim()))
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

        const modIngredients = recipeMap.get(modGuid)
        if (!modIngredients || modIngredients.length === 0) continue

        const modHasExplicitDt = modIngredients.some(
          (x: any) =>
            String(x.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
            inventoryItemsMap.has(x.inventory_item_id)
        )
        for (const modIng of modIngredients) {
          const modRecipeType = String(modIng.type || 'food').trim().toLowerCase()
          const isModCogs = modRecipeType.startsWith('cogs_')
          // Los sub-tacos de un Taco Plate van servidos en el empaque del plato (no en empaque individual de taco)
          if (isSubTaco && isModCogs) continue
          if (!isModCogs && codexHandledItemIds.has(modIng.inventory_item_id)) continue
          if (
            modIng.inventory_item_id === PARTY_TRAY_EMPTY_GALLON_ITEM_ID &&
            codexHandledItemIds.has(PARTY_TRAY_EMPTY_GALLON_ITEM_ID)
          ) {
            continue
          }

          if (!matchesChannelType(modRecipeType, pmixItem.group_name, modHasExplicitDt)) continue

          const modItem = inventoryItemsMap.get(modIng.inventory_item_id)
          if (!modItem) continue

          const modIngQty = Number(modIng.quantity) || 0
          const rawUsage = calculateRawUsage(
            modIngQty,
            modIng.unit || 'oz',
            modItem.yield_percent || 100,
            modRecipeType
          )

          const itemUsage = calculateInventoryUsage(
            rawUsage.quantity * effectiveModCount,
            rawUsage.unit,
            modItem.unit_type || 'pza',
            modItem.quantity_per_unit,
            modItem.unit_measure,
            modItem.id
          )

          const current = usageAccumulator.get(modItem.id) || 0
          usageAccumulator.set(modItem.id, current + itemUsage)
        }
      }
    }

    // Fallback WAX (EL1254) si "Partido en Dos" / "Cut in Half" vino en el nombre sin modifier GUID cubierto
    if (burritoCut.fallbackWaxUnits > 0 && !isStep18Handled) {
      const waxItem = inventoryItemsMap.get(WAX_EL1254_ITEM_ID)
      if (waxItem) {
        const waxQtyPerUnit = getBurritoCutInHalfWaxQtyPerUnit(pmixItem.group_name)
        const waxType = resolveCogsTypeForDiningOption(pmixItem.group_name)
        const rawWax = calculateRawUsage(waxQtyPerUnit, 'pza', waxItem.yield_percent || 100, waxType)
        const waxUsage = calculateInventoryUsage(
          rawWax.quantity * burritoCut.fallbackWaxUnits,
          rawWax.unit,
          waxItem.unit_type || 'pza',
          waxItem.quantity_per_unit,
          waxItem.unit_measure,
          waxItem.id
        )
        if (waxUsage > 0) {
          usageAccumulator.set(WAX_EL1254_ITEM_ID, (usageAccumulator.get(WAX_EL1254_ITEM_ID) || 0) + waxUsage)
        }
      }
    }
  }

  // 4b. Sumar Cajas Catering extra confirmadas en Entrega Blindada (SKU 231880, sin doble conteo de Party Trays)
  try {
    const extraBoxesByStore = await fetchExtraDeliveryCateringBoxesByStore({
      supabase,
      startDate: businessDate,
      endDate: businessDate,
      storeNumericId: numericStoreId,
    })
    const storeExtraBoxes = Array.from(extraBoxesByStore.values()).reduce(
      (sum, row) => sum + (row.extraBoxesForCogs || 0),
      0
    )
    if (storeExtraBoxes > 0 && inventoryItemsMap.has(PARTY_TRAY_CATERING_BOX_ITEM_ID)) {
      const boxItem = inventoryItemsMap.get(PARTY_TRAY_CATERING_BOX_ITEM_ID)!
      const boxUsage = calculateInventoryUsage(
        storeExtraBoxes,
        'pza',
        boxItem.unit_type || 'pza',
        boxItem.quantity_per_unit,
        boxItem.unit_measure,
        boxItem.id
      )
      if (boxUsage > 0) {
        usageAccumulator.set(
          PARTY_TRAY_CATERING_BOX_ITEM_ID,
          (usageAccumulator.get(PARTY_TRAY_CATERING_BOX_ITEM_ID) || 0) + boxUsage
        )
      }
    }
  } catch (boxErr: any) {
    console.warn(`[UsageSync] Advertencia cargando cajas catering de Entrega Blindada:`, boxErr?.message)
  }

  // 5. Preparar filas para upsert en `inventory_usage_log`
  const summary: DailyUsageSummary[] = []
  const upsertRows: any[] = []
  const nowIso = new Date().toISOString()

  for (const [itemId, usageQty] of usageAccumulator.entries()) {
    const item = inventoryItemsMap.get(itemId)
    if (!item) continue

    const roundedUsage = Number(usageQty.toFixed(4))
    if (!Number.isFinite(roundedUsage) || roundedUsage <= 0) continue

    summary.push({
      inventoryItemId: itemId,
      itemName: item.name,
      theoreticalUsage: roundedUsage,
      unitType: item.unit_type || 'pza'
    })

    upsertRows.push({
      store_id: dbStoreId,
      business_date: businessDate,
      inventory_item_id: itemId,
      theoretical_usage: roundedUsage,
      updated_at: nowIso,
    })
  }

  // 6. Guardar en Supabase (`inventory_usage_log`) con upsert atómico y poda segura post-upsert de huérfanos
  if (upsertRows.length > 0) {
    const { error: upsertError } = await supabase
      .from('inventory_usage_log')
      .upsert(upsertRows, { onConflict: 'store_id,business_date,inventory_item_id' })

    if (upsertError) {
      console.error(`[UsageSync] Error al hacer upsert en inventory_usage_log:`, upsertError.message)
      throw upsertError
    }

    // Podar limpiamente ítems huérfanos que ya no existan en el cálculo vigente (solo tras upsert exitoso)
    const validItemIdSet = new Set(upsertRows.map((r) => String(r.inventory_item_id)))
    const { data: existingLogRows, error: existingLogErr } = await supabase
      .from('inventory_usage_log')
      .select('id, inventory_item_id')
      .eq('store_id', dbStoreId)
      .eq('business_date', businessDate)

    if (existingLogErr) {
      console.warn(
        `[UsageSync] Advertencia verificando huérfanos en inventory_usage_log (${dbStoreId} ${businessDate}):`,
        existingLogErr.message
      )
    } else if (existingLogRows && existingLogRows.length > 0) {
      const orphanRowIds = existingLogRows
        .filter((r: any) => !validItemIdSet.has(String(r.inventory_item_id)))
        .map((r: any) => r.id)
      for (let i = 0; i < orphanRowIds.length; i += 150) {
        const slice = orphanRowIds.slice(i, i + 150)
        const { error: delErr } = await supabase
          .from('inventory_usage_log')
          .delete()
          .in('id', slice)
        if (delErr) {
          console.warn(
            `[UsageSync] Advertencia podando ${slice.length} huérfanos en inventory_usage_log:`,
            delErr.message
          )
        }
      }
      if (orphanRowIds.length > 0) {
        console.log(
          `[UsageSync] Podados ${orphanRowIds.length} ítems huérfanos en inventory_usage_log (${dbStoreId} ${businessDate})`
        )
      }
    }

    console.log(`[UsageSync] Sincronizados exitosamente ${upsertRows.length} ingredientes en inventory_usage_log`)
  }

  return summary
}
