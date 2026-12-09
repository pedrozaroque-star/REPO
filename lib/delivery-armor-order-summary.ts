/**
 * @module lib/delivery-armor-order-summary
 * @description Consolida los artículos de una orden de Delivery Armor en un resumen rápido y compacto
 *              separando estrictamente platillos/comida y bebidas (con conteo total de unidades) para
 *              lectura instantánea en la tableta de empaque (`/admin/blindaje-delivery/empaque`).
 *
 * @businessRules
 * - Consolida artículos repetidos con el mismo nombre (insensible a mayúsculas/tildes/espacios extra)
 *   sumando sus cantidades (ej. 2 líneas de "Taco Asada" -> "3× Taco Asada"), sin saturar con modificadores.
 * - Separa bebidas usando `isDrink` / `isHighRiskDrink` del backend más respaldo de palabras clave
 *   oficiales del menú de Tacos Gavilan (Horchata, Jamaica, Piña, Tamarindo, Champurrado, Café de Olla,
 *   Jarritos, Mexican Coke, sodas, agua, jugos, etc.) para que ninguna bebida quede oculta entre platillos.
 * - Ignora líneas con `quantity <= 0` o nombre vacío.
 *
 * @dataFlow
 * - `Order.items` (Toast POS -> `/api/delivery-armor/orders`) -> `summarizeDeliveryOrderContents()`
 *   -> Tarjeta compacta izquierda + Bloque de Resumen Rápido en detalle de la orden.
 *
 * @notes
 * - Módulo puro sin dependencias externas para uso directo en React y pruebas unitarias `npx tsx`.
 */

export interface DeliveryOrderItemLike {
  name?: string | null
  displayName?: string | null
  quantity?: number | null
  isDrink?: boolean | null
  isHighRiskDrink?: boolean | null
}

export interface ConsolidatedOrderSummaryLine {
  key: string
  name: string
  quantity: number
  isDrink: boolean
}

export interface DeliveryOrderQuickSummary {
  foodItems: ConsolidatedOrderSummaryLine[]
  drinkItems: ConsolidatedOrderSummaryLine[]
  totalFoodUnits: number
  totalDrinkUnits: number
  totalUnits: number
}

function normalizeForMatch(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function isBeverageSummaryItem(item: DeliveryOrderItemLike): boolean {
  if (item.isDrink === true || item.isHighRiskDrink === true) return true
  const rawName = String(item.name || item.displayName || '')
  const n = normalizeForMatch(rawName)
  if (!n) return false
  // Evitar falsos positivos en condimentos/guarniciones como "Limes" o salsas
  if (n === 'limes' || n === 'side limes' || n.startsWith('salsa ')) return false

  return (
    n.includes('horchata') ||
    n.includes('jamaica') ||
    n.includes('tamarindo') ||
    n.includes('pina') ||
    n.includes('pineapple') ||
    n.includes('champurrado') ||
    n.includes('atole') ||
    n.includes('agua fresca') ||
    n.includes('aguas frescas') ||
    n.includes('agua ') ||
    n === 'agua' ||
    n.includes('water') ||
    n.includes('soda') ||
    n.includes('coke') ||
    n.includes('coca') ||
    n.includes('sprite') ||
    n.includes('fanta') ||
    n.includes('squirt') ||
    n.includes('pepsi') ||
    n.includes('jarrito') ||
    n.includes('sidral') ||
    n.includes('mundet') ||
    n.includes('manzanita') ||
    n.includes('sangria') ||
    n.includes('boing') ||
    n.includes('topo chico') ||
    n.includes('mineral') ||
    n.includes('dr pepper') ||
    n.includes('7up') ||
    n.includes('gatorade') ||
    n.includes('powerade') ||
    n.includes('coffee') ||
    n.includes('cafe') ||
    n.includes('iced tea') ||
    n.includes('sweet tea') ||
    n.includes('lemonade') ||
    n.includes('limeade') ||
    n.includes('jugo') ||
    n.includes('drink') ||
    n.includes('bebida') ||
    n.includes('gallon') ||
    n.includes('galon') ||
    n.includes('olla ')
  )
}

/**
 * Agrupa artículos repetidos y separa platillos de bebidas para vista rápida en la tableta.
 */
export function summarizeDeliveryOrderContents(
  items: readonly DeliveryOrderItemLike[] | null | undefined
): DeliveryOrderQuickSummary {
  const foodMap = new Map<string, ConsolidatedOrderSummaryLine>()
  const drinkMap = new Map<string, ConsolidatedOrderSummaryLine>()

  for (const raw of items || []) {
    const cleanName = String(raw?.name || raw?.displayName || '').replace(/\s+/g, ' ').trim()
    const qty = Number(raw?.quantity ?? 0)
    if (!cleanName || !Number.isFinite(qty) || qty <= 0) continue

    const isDrink = isBeverageSummaryItem(raw)
    const key = normalizeForMatch(cleanName)
    const targetMap = isDrink ? drinkMap : foodMap
    const existing = targetMap.get(key)
    if (existing) {
      existing.quantity += qty
    } else {
      targetMap.set(key, {
        key,
        name: cleanName,
        quantity: qty,
        isDrink
      })
    }
  }

  const foodItems = Array.from(foodMap.values())
  const drinkItems = Array.from(drinkMap.values())
  const totalFoodUnits = foodItems.reduce((sum, it) => sum + it.quantity, 0)
  const totalDrinkUnits = drinkItems.reduce((sum, it) => sum + it.quantity, 0)

  return {
    foodItems,
    drinkItems,
    totalFoodUnits,
    totalDrinkUnits,
    totalUnits: totalFoodUnits + totalDrinkUnits
  }
}
