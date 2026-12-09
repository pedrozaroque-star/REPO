/**
 * @module lib/delivery-armor-store-scope
 * @description Catálogo canónico de las 15 sucursales activas de Tacos Gavilan y política determinista
 *              para bloquear la selección de sucursal de Blindaje Delivery según la sesión autenticada.
 *
 * @businessRules
 * - **Bloqueo por sesión del manager/asistente**: Todo usuario no global (`manager`, `gerente`,
 *   `general_manager`, `asistente`, `assistant`, `shift_leader`, etc.) queda bloqueado estrictamente
 *   a su sucursal asignada (`user.store_id`, con respaldo en `user.store_scope` o `user.store_ids`).
 *   Ignora cualquier `?storeId=` en la URL o valor previo en `localStorage`.
 * - **Roles globales multitienda**: `admin`, `administrador`, `supervisor`, `accounting`, `contador`
 *   y `auditor` conservan el selector alfabético de las 15 sucursales (y `"Todas las Sucursales"` en
 *   el panel de Historial de Custodia).
 * - **Fail-closed sin sucursal**: Si un usuario no global no tiene sucursal asignada, se marca
 *   `missingStoreAssignment = true` y `effectiveStoreId = null` (jamás cae silenciosamente en Slauson #7).
 * - **Orden alfabético sin `#`**: Las 15 sucursales se muestran ordenadas alfabéticamente y sin prefijo `#`.
 *
 * @dataFlow
 * - `useAuth()` (`teg_user`) -> `resolveDeliveryArmorClientStorePolicy()` -> UI Tableta (`/admin/blindaje-delivery/empaque`,
 *   `/tablet/blindaje-delivery`) y Panel (`/admin/blindaje-delivery`).
 *
 * @notes
 * - Módulo puro sin dependencias de servidor ni de React para facilitar pruebas unitarias y reutilización
 *   tanto en cliente como en rutas de API.
 */

export interface DeliveryArmorStoreOption {
  id: number
  code: string
  name: string
}

export const DELIVERY_ARMOR_STORES: readonly DeliveryArmorStoreOption[] = [
  { id: 4, code: 'AZUSA', name: 'Azusa' },
  { id: 13, code: 'BELL', name: 'Bell' },
  { id: 16, code: 'DOWNEY', name: 'Downey' },
  { id: 8, code: 'HOLLYWOOD', name: 'Hollywood' },
  { id: 11, code: 'HPARK', name: 'Huntington Park' },
  { id: 5, code: 'LABROADWY', name: 'LA Broadway' },
  { id: 6, code: 'LACENTRAL', name: 'LA Central' },
  { id: 10, code: 'LAPUENTE', name: 'La Puente' },
  { id: 14, code: 'LYNWOOD', name: 'Lynwood' },
  { id: 12, code: 'NORWALK', name: 'Norwalk' },
  { id: 1, code: 'RIALTO', name: 'Rialto' },
  { id: 9, code: 'SANTAANA', name: 'Santa Ana' },
  { id: 7, code: 'SLAUSON', name: 'Slauson' },
  { id: 15, code: 'SOUTHGATE', name: 'South Gate' },
  { id: 3, code: 'WCOVINA', name: 'West Covina' }
] as const

export const GLOBAL_DELIVERY_ARMOR_ROLES = new Set([
  'admin',
  'administrador',
  'supervisor',
  'accounting',
  'contador',
  'auditor'
])

export interface DeliveryArmorSessionUserLike {
  role?: string | null
  store_id?: string | number | null
  store_scope?: string[] | string | null
  store_ids?: Array<string | number> | null
}

export interface DeliveryArmorClientStorePolicy {
  isGlobalRole: boolean
  canSelectStore: boolean
  lockedStoreId: number | null
  lockedStoreName: string | null
  effectiveStoreId: number | null
  missingStoreAssignment: boolean
}

function normalizeStoreToken(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/tacos\s*(?:el\s*)?gavilan/g, '')
    .replace(/[^a-z0-9]/g, '')
}

export function isValidDeliveryArmorStoreId(value: unknown): value is number {
  const num = Number(value)
  return Number.isInteger(num) && num > 0 && DELIVERY_ARMOR_STORES.some(s => s.id === num)
}

export function getDeliveryArmorStoreById(storeId: number | null | undefined): DeliveryArmorStoreOption | null {
  if (!storeId) return null
  return DELIVERY_ARMOR_STORES.find(s => s.id === Number(storeId)) || null
}

export function resolveStoreIdFromToken(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  const num = Number(raw)
  if (Number.isInteger(num) && num > 0 && DELIVERY_ARMOR_STORES.some(s => s.id === num)) {
    return num
  }
  const norm = normalizeStoreToken(String(raw))
  if (!norm) return null
  const match = DELIVERY_ARMOR_STORES.find(
    s => normalizeStoreToken(s.code) === norm || normalizeStoreToken(s.name) === norm
  )
  return match ? match.id : null
}

export function isGlobalDeliveryArmorRole(role: string | null | undefined): boolean {
  const norm = String(role || '').trim().toLowerCase()
  return GLOBAL_DELIVERY_ARMOR_ROLES.has(norm)
}

/**
 * Resuelve la política de selección y bloqueo de sucursal para la interfaz cliente de Blindaje Delivery.
 * - Para roles no globales (`manager`, `asistente`, etc.), bloquea estrictamente la sucursal a la sesión
 *   del usuario e ignora `urlStoreId` y `storedStoreId`.
 * - Para roles globales (`admin`, `supervisor`, `accounting`), permite seleccionar libremente cualquier tienda.
 */
export function resolveDeliveryArmorClientStorePolicy(
  user: DeliveryArmorSessionUserLike | null | undefined,
  options?: {
    urlStoreId?: number | string | null
    storedStoreId?: number | string | null
    fallbackStoreId?: number
  }
): DeliveryArmorClientStorePolicy {
  const fallbackStoreId = options?.fallbackStoreId ?? 7

  if (!user) {
    return {
      isGlobalRole: false,
      canSelectStore: false,
      lockedStoreId: null,
      lockedStoreName: null,
      effectiveStoreId: null,
      missingStoreAssignment: false
    }
  }

  const isGlobal = isGlobalDeliveryArmorRole(user.role)

  if (isGlobal) {
    const fromUrl = Number(options?.urlStoreId)
    const fromStorage = Number(options?.storedStoreId)
    const effective = isValidDeliveryArmorStoreId(fromUrl)
      ? fromUrl
      : isValidDeliveryArmorStoreId(fromStorage)
      ? fromStorage
      : fallbackStoreId

    return {
      isGlobalRole: true,
      canSelectStore: true,
      lockedStoreId: null,
      lockedStoreName: null,
      effectiveStoreId: effective,
      missingStoreAssignment: false
    }
  }

  // Usuario de tienda (manager / asistente / shift_leader): resolver exclusivamente desde su sesión
  let assignedStoreId: number | null = resolveStoreIdFromToken(user.store_id)

  if (assignedStoreId === null && user.store_scope) {
    const scopeList = Array.isArray(user.store_scope) ? user.store_scope : [user.store_scope]
    for (const entry of scopeList) {
      const candidate = resolveStoreIdFromToken(entry)
      if (candidate !== null) {
        assignedStoreId = candidate
        break
      }
    }
  }

  if (assignedStoreId === null && Array.isArray(user.store_ids)) {
    for (const entry of user.store_ids) {
      const candidate = resolveStoreIdFromToken(entry)
      if (candidate !== null) {
        assignedStoreId = candidate
        break
      }
    }
  }

  const storeObj = getDeliveryArmorStoreById(assignedStoreId)

  return {
    isGlobalRole: false,
    canSelectStore: false,
    lockedStoreId: storeObj ? storeObj.id : null,
    lockedStoreName: storeObj ? storeObj.name : null,
    effectiveStoreId: storeObj ? storeObj.id : null,
    missingStoreAssignment: !storeObj
  }
}
