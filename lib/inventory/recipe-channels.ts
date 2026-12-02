/**
 * @module lib/inventory/recipe-channels
 * @description Catálogo canónico de canales de venta para recetas, consumo teórico y empaque.
 * @businessRules Los ingredientes base aplican a todos los canales; los empaques pueden variar
 *                entre for_here, to_go, drive_thru y delivery. Las bolsas exteriores compartidas
 *                se calculan a nivel ticket, nunca como componente fijo de cada artículo.
 * @dataFlow Toast dining option/source → canonical channel → recipe automation rule → consumption engine.
 * @notes Drive Thru se mantiene separado de To Go porque puede requerir utensilios sellados distintos.
 *   La resolución de tickets exige evidencia. Nombre explícito prevalece sobre behavior: Lynwood configura Drive Thru como DINE_IN.
 *   TakeOut de plataformas y Toast Online usan empaque Delivery sin modificar el canal comercial de venta.
 *   [2026-12-02] Corregido `Kiosk Take Out` (kioskos en tienda Hollywood/LA Central) → `cogs_takeout` / `'to_go'`
 *   (y `Kiosk Dine In` → `cogs_dine_in` / `'for_here'`) para eliminar inflación +29.2% en empaque Delivery;
 *   corregido `resolveTicketChannel` en `Toast Online` / `Toast Online Ordering` / `3rd Party` para no devolver `'unknown'`.
 */

export const RECIPE_CHANNELS = ['for_here', 'to_go', 'drive_thru', 'delivery'] as const

export type RecipeChannel = (typeof RECIPE_CHANNELS)[number]

export type CogsRecipeType = 'cogs_dine_in' | 'cogs_takeout' | 'cogs_drive_thru' | 'cogs_delivery'

/**
 * Mapea cualquier `diningOption` / `group_name` de Toast POS al tipo canónico de empaque (`recipes.type`):
 * - Kiosk en tienda (`Kiosk Dine In` / `Kiosk For Here` -> `cogs_dine_in`; `Kiosk Take Out` / `Kiosk To Go` -> `cogs_takeout`)
 * - Delivery / Uber / DoorDash / Grubhub / Postmates / Caviar / 3rd Party / Toast Online / TakeOut -> `cogs_delivery`
 * - Drive Thru / DT -> `cogs_drive_thru` (cubiertos negros envueltos, tapa+popote rojo obligatorio, tapón naranja caliente)
 * - For Here / Dine In -> `cogs_dine_in` (sin tapa en 4oz/8oz/983/981, sin cubiertos fijos)
 * - Default (To Go / Pick Up / Phone) -> `cogs_takeout`
 */
export function resolveCogsTypeForDiningOption(diningOption?: string | null): CogsRecipeType {
  const raw = String(diningOption || '').trim().toLowerCase().replace(/[_-]+/g, ' ')
  if (!raw || raw === 'uncategorized') return 'cogs_takeout'
  if (/\bkiosk\b/.test(raw)) {
    if (/\b(for\s*here|dine\s*in|comedor)\b/.test(raw)) return 'cogs_dine_in'
    return 'cogs_takeout'
  }
  if (
    /\b(uber|uber\s*eats|door\s*dash|doordash|grub\s*hub|grubhub|postmates|caviar|delivery|3rd\s*party|third\s*party|toast\s*online|toast\s*pickup\s*app|online\s*ordering|take\s*out|takeout)\b/.test(
      raw
    )
  ) {
    return 'cogs_delivery'
  }
  if (/\bdrive\s*(thru|through)\b|\bdt\b/.test(raw)) {
    return 'cogs_drive_thru'
  }
  if (/\b(for\s*here|dine\s*in|comedor)\b/.test(raw)) {
    return 'cogs_dine_in'
  }
  return 'cogs_takeout'
}

export function resolvePackagingChannel(input: {
  diningOption?: string | null; behavior?: string | null; source?: string | null; deliveryService?: string | null
}): RecipeChannel | 'unknown' {
  const salesChannel = resolveTicketChannel(input)
  const name = (input.diningOption || '').toLowerCase().replace(/[_-]+/g, ' ')
  const context = `${name} ${input.source || ''} ${input.deliveryService || ''}`.toLowerCase()
  if (/\bkiosk\b/.test(name)) {
    if (/\b(for\s*here|dine\s*in|comedor)\b/.test(name)) return 'for_here'
    return 'to_go'
  }
  if (/\b(toast\s*online|online\s*ordering|take\s*out|takeout|toast\s*pickup\s*app)\b/.test(name)) return 'delivery'
  if (/\b(uber|uber\s*eats|doordash|door\s*dash|grubhub|grub\s*hub|postmates|caviar|3rd\s*party|third\s*party)\b/.test(context)) {
    return 'delivery'
  }
  return salesChannel
}

export function resolveTicketChannel(input: {
  diningOption?: string | null; behavior?: string | null; source?: string | null; deliveryService?: string | null
}): RecipeChannel | 'unknown' {
  const name = (input.diningOption || '').toLowerCase().replace(/[_-]+/g, ' ')
  if (/\bkiosk\b/.test(name)) {
    if (/\b(for\s*here|dine\s*in|comedor)\b/.test(name)) return 'for_here'
    return 'to_go'
  }
  if (/\bdrive\s*(thru|through)\b|\bdt\b/.test(name)) return 'drive_thru'
  if (/\b(uber|uber\s*eats|doordash|door\s*dash|grubhub|grub\s*hub|postmates|caviar|delivery|3rd\s*party|third\s*party)\b/.test(name)) {
    return 'delivery'
  }
  if (/\b(toast\s*online|online\s*ordering|toast\s*pickup\s*app)\b/.test(name)) {
    return input.behavior === 'DELIVERY' ? 'delivery' : 'to_go'
  }
  if (/\b(to\s*go|take\s*out|takeout|pick\s*up|pickup|phone)\b/.test(name)) return 'to_go'
  if (/\b(for\s*here|dine\s*in|comedor)\b/.test(name)) return 'for_here'
  if (input.behavior === 'DELIVERY') return 'delivery'
  if (input.behavior === 'TAKE_OUT') return 'to_go'
  if (input.behavior === 'DINE_IN') return 'for_here'
  if (/\bpickup\b/i.test(input.source || '')) return 'to_go'
  if (/\b(uber|uber\s*eats|doordash|door\s*dash|grubhub|grub\s*hub|postmates|caviar|3rd\s*party|third\s*party)\b/i.test(input.deliveryService || '')) {
    return 'delivery'
  }
  if (/\bonline\b/i.test(input.source || '')) return 'to_go'
  return 'unknown'
}

export const RECIPE_CHANNEL_LABELS: Record<RecipeChannel, string> = {
  for_here: 'For Here',
  to_go: 'To Go',
  drive_thru: 'Drive Thru',
  delivery: 'Delivery',
}

/** Converts Toast metadata to the channel used by recipe rules (strict word boundaries, aligned with canonical resolvers). */
export function resolveRecipeChannel(input: {
  diningOption?: string | null
  source?: string | null
  deliveryService?: string | null
}): RecipeChannel {
  const resolved = resolvePackagingChannel(input)
  return resolved === 'unknown' ? 'for_here' : resolved
}

/**
 * Regla operativa "Burrito Partido en Dos / Cut in Half":
 * - En TODOS los Burritos (Regular, Super, Pura Carne, Super PC, Desayuno), cuando se ordena
 *   "Partido en Dos" / "Cut in Half", se sustituye el papel aluminio `721PR` (`1 ×`) de la
 *   receta base por papel WAX `EL1254`:
 *     * For Here (`cogs_dine_in`): `1 × EL1254` (mantiene plato `EP9PR`, quita `721PR`).
 *     * Para llevar (`cogs_takeout`, `cogs_drive_thru`, `cogs_delivery`): `2 × EL1254`
 *       (mantiene bolsa proporcional y servilletas Delivery, quita `721PR`).
 */
export const FOIL_721PR_ITEM_ID = 'c037c42a-8ad9-4aed-a6da-5143ecdee737'
export const WAX_EL1254_ITEM_ID = '2275a3db-0ab2-433e-abc4-419058f987ee'
export const BURRITO_CUT_IN_HALF_MOD_GUIDS = new Set<string>([
  'fda015b4-3d96-4ac9-ade8-a411eb4e747b', // Partido en Dos ([Mod] S.Burrito Mods (In Store))
])

export function isBurritoMenuItem(name?: string | null): boolean {
  return /\bburrito\b/i.test(String(name || ''))
}

export function isBurritoCutInHalfText(text?: string | null): boolean {
  const norm = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  return /\b(?:partido\s*(?:en\s*)?(?:dos|2)|cut\s*in\s*(?:half|2|two)|split\s*in\s*(?:half|2|two))\b/i.test(norm)
}

export function isBurritoCutInHalfModifier(guid?: string | null, modifierName?: string | null): boolean {
  const cleanGuid = String(guid || '').trim()
  if (cleanGuid && BURRITO_CUT_IN_HALF_MOD_GUIDS.has(cleanGuid)) return true
  return isBurritoCutInHalfText(modifierName)
}

export function getBurritoCutInHalfWaxQtyPerUnit(diningOption?: string | null): number {
  return resolveCogsTypeForDiningOption(diningOption) === 'cogs_dine_in' ? 1 : 2
}

export interface BurritoCutInHalfContext {
  cutInHalfUnits: number
  cutInHalfShare: number
  fallbackWaxUnits: number
}

export function computeBurritoCutInHalfContext(input: {
  itemName?: string | null
  quantity: number
  modifierGuids?: ReadonlyArray<string> | null
  menuItemNameByGuid?: ReadonlyMap<string, string> | null
  hasModifierWaxCogs?: (guid: string) => boolean
}): BurritoCutInHalfContext {
  const qty = Number(input.quantity) || 0
  if (qty <= 0 || !isBurritoMenuItem(input.itemName)) {
    return { cutInHalfUnits: 0, cutInHalfShare: 0, fallbackWaxUnits: 0 }
  }

  const modGuids = Array.isArray(input.modifierGuids) ? input.modifierGuids : []
  let rawModCutCount = 0
  let rawModWaxCoveredCount = 0

  for (const rawGuid of modGuids) {
    const g = String(rawGuid || '').trim()
    if (!g) continue
    const modName = input.menuItemNameByGuid?.get(g)
    if (isBurritoCutInHalfModifier(g, modName)) {
      rawModCutCount += 1
      if (input.hasModifierWaxCogs?.(g)) {
        rawModWaxCoveredCount += 1
      }
    }
  }

  let cutInHalfUnits = 0
  let fallbackWaxUnits = 0

  if (rawModCutCount > 0) {
    cutInHalfUnits = Math.min(qty, rawModCutCount)
    const coveredUnits = Math.min(qty, rawModWaxCoveredCount)
    fallbackWaxUnits = Math.max(0, cutInHalfUnits - coveredUnits)
  } else if (isBurritoCutInHalfText(input.itemName)) {
    cutInHalfUnits = qty
    fallbackWaxUnits = qty
  }

  const cutInHalfShare = qty > 0 ? Math.min(1, Math.max(0, cutInHalfUnits / qty)) : 0
  return { cutInHalfUnits, cutInHalfShare, fallbackWaxUnits }
}

export function applyBurritoCutInHalfFoilReduction<
  T extends { inventory_item_id: string; quantity: number; type?: string }
>(ingredients: T[], cutInHalfShare: number): T[] {
  const share = Math.min(1, Math.max(0, Number(cutInHalfShare) || 0))
  if (share <= 1e-9) return ingredients
  const keepFactor = 1 - share
  const out: T[] = []
  for (const ing of ingredients) {
    const isCogs = String(ing.type || '').trim().toLowerCase().startsWith('cogs_')
    if (isCogs && ing.inventory_item_id === FOIL_721PR_ITEM_ID) {
      if (keepFactor > 1e-6) {
        out.push({
          ...ing,
          quantity: Number((Number(ing.quantity || 0) * keepFactor).toFixed(6)),
        })
      }
      continue
    }
    out.push(ing)
  }
  return out
}
