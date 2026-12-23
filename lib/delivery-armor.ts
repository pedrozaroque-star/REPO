/**
 * @module lib/delivery-armor
 * @description Módulo central de Blindaje Delivery para Tacos Gavilan.
 *   - Integra Toast API v2 Orders y Dining Options para captura exhaustiva de pedidos off-premise (DoorDash, Uber Eats, Grubhub, Toast Online, Curbside, Takeout).
 *   - Valida la identidad del personal mediante PIN de 4 dígitos sincronizado directamente desde RONOS (Cingular HR), no de Toast.
 *   - Administra cuatro controles operativos rápidos, evidencia proporcional al riesgo y la liberación segura de la bolsa.
 *   - Genera expedientes de disputa (Dispute Dossiers) automáticos con argumentación legal en inglés para DoorDash Merchant Portal y Uber Eats Manager.
 *
 * @businessRules
 *   - El día laboral inicia a las 6:00 AM y termina a las 5:59 AM del día siguiente. El turno PM inicia a las 5:00 PM.
 *   - Protocolo Toast API: NUNCA hardcodear GUIDs de Dining Options; siempre traducir vía getDiningOptionsMap().
 *   - Ninguna bolsa se libera sin confirmar platillos, bebidas, cantidad de bolsas, sello y verificación nativa de la plataforma.
 *   - Las bebidas refrigeradas (Horchatas, sodas mexicanas, aguas frescas) son marcadas como ítems de alto riesgo (High Risk) para evitar olvidos.
 *   - La entrega al repartidor requiere validación de app activa y registro del PIN de RONOS del colaborador en turno.
 *
 * @dataFlow
 *   Toast API (/ordersBulk, /diningOptions) + RONOS (ronos_employee_timecards_cache) -> delivery-armor -> Supabase (delivery_packing_audits + bucket delivery-evidence) -> UI Tablet / Admin.
 *
 * @notes
 *   - Desarrollado inicialmente para el plan piloto en Slauson (Tienda #7) y LA Central (Tienda #6), extensible a las 15 sucursales de Tacos Gavilan.
 *   - Blindaje anti-regresión de estatus (Oct 2026):
 *     1) saveAuditProgress y confirmHandoffToDriver jamás descartan la acción de una cajera con PIN válido en RONOS aunque la sesión en order_ready_settings haya expirado por desfase de heartbeat; renuevan la sesión automáticamente y guardan la orden.
 *     2) fetchOffPremiseOrders consulta delivery_packing_audits filtrado explícitamente por los GUIDs activos (.in('toast_order_guid', chunk)) para nunca truncar por el límite de 1,000 filas de PostgREST, y mantiene caché de respaldo (lastKnownAuditsByGuid) ante micro-cortes de red.
 *     3) Ninguna orden con estatus DELIVERED o con historial everDeliveredAt puede regresarse a EMPACANDO ni eliminarse con undoPackingAudit.
 *   - Fix 2026-11-11 (Soporte Prefijo Caviar `CAV`): `extractPlatformOrderIdentity` reconoce órdenes del canal hermano Caviar (`CAV <hex8>`) junto con `DD` y `SF` para empate determinístico contra DoorDash Payouts.
 *   - 2026-11-19 (Paquete 2A): Caché RAM 60s para fallback de `syncStoreRonosRoster`, caché RAM 1h para consulta `stores`, throttle 120s/sucursal en `autoExpireUnclaimedAudits` y throttle 60s/sucursal en `saveStoreOrdersL2Cache`.
 *   - 2026-12-01 (Blindaje Toast 401 + `ci_small`): (1) `toastArmorFetchWithAuthRetry` agrega `AbortSignal.timeout(15_000)` y reintento inmediato con `invalidateAuthToken` + `getAuthToken(true)` ante `HTTP 401 Unauthorized` en `fetchDiningOptionsMap` y `ordersBulk`; (2) reemplazado `SELECT *` en `delivery_packing_audits` por proyección explícita `DELIVERY_AUDIT_SELECT_COLUMNS` (excluye JSONB pesado `items_json`) + chunking `<= 150`; (3) deduplicación single-flight (`fetchOffPremiseInflight`) de extremo a extremo para evitar ráfagas simultáneas de consultas idénticas a Supabase.
 */

import { supabaseAdmin } from './supabase'
import { getAuthToken, invalidateAuthToken } from './toast-api'
import { RONOS_STORES_MAP, getRonosWeeks, getRonosWeekEmployees } from './ronos-api'

// Host de Toast API (dinámico para pruebas locales y entornos)
function getToastApiHost(): string {
  return process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
}

const DELIVERY_AUDIT_SELECT_COLUMNS =
  'id, store_id, toast_order_guid, status, order_opened_at, matched_items, match_completed, photo_open_url, photo_sealed_url, packer_ronos_name, packed_at, handed_by_ronos_name, handed_at, driver_name, driver_confirmed, quick_checks, expected_bag_count, confirmed_bag_count, catering_box_count, risk_level, risk_reasons, evidence_policy, courier_verification_method, courier_order_reference, live_pickup_confirmed'
const DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS = `${DELIVERY_AUDIT_SELECT_COLUMNS}, handed_by_ronos_user_id`
const DELIVERY_AUDIT_IN_CHUNK_SIZE = 150
const TOAST_ARMOR_FETCH_TIMEOUT_MS = 15_000

// Tipos del Módulo Blindaje Delivery
export type DeliveryPlatform = 
  | 'DOORDASH'
  | 'UBER_EATS'
  | 'GRUBHUB'
  | 'TOAST_ONLINE'
  | 'TAKEOUT'
  | 'OTHER'

export type AuditStatus = 
  | 'PENDING_MATCH'
  | 'MATCHED'
  | 'PACKED_AND_SEALED'
  | 'DELIVERED'
  | 'DISPUTED'
  | 'UNCLAIMED_2H'

export const UNCLAIMED_DRIVER_TIMEOUT_MS = 2 * 60 * 60 * 1000 // 2 horas (120 minutos) sin recolección de chofer

export type DeliveryRiskLevel = 'NORMAL' | 'HIGH'
export type EvidencePolicy = 'NONE' | 'SEALED_BAG'
export type CourierVerificationMethod = 'DOORDASH_QR' | 'PLATFORM_ORDER_ID' | 'APP_ORDER_SCREEN'
export type KdsPrepStatus = 'IN_KITCHEN' | 'READY'

export interface PlatformOrderIdentity {
  platformOrderKey: string
  shortOrderKey: string
  cleanCustomerName: string
  maskedCustomerName: string
  assignedDriverHint?: string | null
}

export interface KdsTimingInfo {
  kdsStatus: KdsPrepStatus
  kdsSentAt: string
  kdsReadyAt: string | null
  kdsPrepSeconds: number | null
}

export interface DeliveryQuickChecks {
  foodComplete: boolean
  drinksComplete: boolean
  bagCountCorrect: boolean
  bagSealed: boolean
  cateringBoxCount?: number
  platformOrderKey?: string
  shortOrderKey?: string
  kdsStatus?: KdsPrepStatus
  kdsSentAt?: string
  kdsReadyAt?: string | null
  kdsPrepSeconds?: number | null
}

export interface OrderItemDetail {
  id: string
  displayName: string
  quantity: number
  price: number
  modifiers: string[]
  isHighRiskDrink: boolean
}

export interface OffPremiseOrder {
  orderGuid: string
  displayNumber: string
  storeId: number
  storeName: string
  platform: DeliveryPlatform
  diningOptionGuid: string
  diningOptionName: string
  customerName: string
  maskedCustomerName: string
  platformOrderKey: string
  shortOrderKey: string
  assignedDriverHint?: string | null
  openedDate: string
  isScheduledFuture?: boolean
  scheduledFor?: string | null
  kdsStatus: KdsPrepStatus
  kdsSentAt: string
  kdsReadyAt: string | null
  kdsPrepSeconds: number | null
  isVoided?: boolean
  items: OrderItemDetail[]
  totalItemsCount: number
  audit?: {
    id: string
    status: AuditStatus
    matchedItems: string[]
    matchCompleted: boolean
    photoOpenUrl?: string | null
    photoSealedUrl?: string | null
    packerName?: string | null
    packedAt?: string | null
    handedByName?: string | null
    handedAt?: string | null
    driverName?: string | null
    driverConfirmed?: boolean
    quickChecks?: DeliveryQuickChecks
    expectedBagCount?: number
    confirmedBagCount?: number | null
    cateringBoxCount?: number
    riskLevel?: DeliveryRiskLevel
    riskReasons?: string[]
    evidencePolicy?: EvidencePolicy
    courierVerificationMethod?: CourierVerificationMethod | null
    courierOrderReference?: string | null
    livePickupConfirmed?: boolean
  }
}

/**
 * Enmascara el nombre del cliente (ej. "Aramis P." -> "A••• P.")
 */
export function maskCustomerName(rawName: string): string {
  const clean = String(rawName || '').trim()
  if (!clean) return 'C•••'
  const parts = clean.split(/\s+/).filter(Boolean)
  const first = parts[0] || 'C'
  const firstChar = first.charAt(0).toUpperCase()
  if (parts.length === 1) {
    return `${firstChar}•••`
  }
  const lastInitial = parts[parts.length - 1].charAt(0).toUpperCase()
  return `${firstChar}••• ${lastInitial}.`
}

export type NameCollisionReason = 'EXACT_NAME' | 'SAME_FIRST_NAME' | 'SIMILAR_NAME'

function normalizeAsciiLetters(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function phoneticFirstToken(token: string): string {
  return token
    .replace(/ph/g, 'f')
    .replace(/ch/g, 'x')
    .replace(/ll/g, 'i')
    .replace(/qu/g, 'k')
    .replace(/c([ei])/g, 's$1')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/g([ei])/g, 'j$1')
    .replace(/h/g, '')
    .replace(/y/g, 'i')
    .replace(/(.)\1+/g, '$1')
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const matrix: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i])
  for (let j = 1; j <= b.length; j++) matrix[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      )
    }
  }
  return matrix[a.length][b.length]
}

const GENERIC_CUSTOMER_TOKENS = new Set(['cliente', 'uber', 'eats', 'doordash', 'grubhub', 'online', 'delivery', 'pickup'])

/**
 * Detecta si dos nombres de clientes son idénticos, comparten el mismo primer nombre (aunque el apellido sea diferente)
 * o son fonéticamente/visualmente muy parecidos (ej. Maria G. vs Maria R., Cristian vs Christian, Jovita vs Jovanna, Carla vs Karla).
 */
export function areCustomerNamesConfusable(
  nameA: string,
  nameB: string
): { confusable: boolean; reason: NameCollisionReason | null } {
  const normA = normalizeAsciiLetters(nameA)
  const normB = normalizeAsciiLetters(nameB)
  if (!normA || !normB) return { confusable: false, reason: null }

  const partsA = normA.split(' ').filter(t => t && !GENERIC_CUSTOMER_TOKENS.has(t))
  const partsB = normB.split(' ').filter(t => t && !GENERIC_CUSTOMER_TOKENS.has(t))
  const firstA = partsA[0] || ''
  const firstB = partsB[0] || ''

  if (firstA.length < 2 || firstB.length < 2) {
    return { confusable: false, reason: null }
  }

  // 1. Nombre y apellido/inicial exactamente iguales
  if (partsA.join(' ') === partsB.join(' ')) {
    return { confusable: true, reason: 'EXACT_NAME' }
  }

  // 2. Mismo primer nombre aunque el apellido o inicial sea diferente (ej. "Maria G." vs "Maria R.")
  if (firstA === firstB) {
    return { confusable: true, reason: 'SAME_FIRST_NAME' }
  }

  // 3. Equivalencia fonética directa (ej. "Cristian" vs "Christian", "Bryan" vs "Brian", "Carla" vs "Karla", "Steven" vs "Stephen")
  const phonA = phoneticFirstToken(firstA)
  const phonB = phoneticFirstToken(firstB)
  if (phonA.length >= 3 && phonA === phonB) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  // 4. Uno contiene al otro como prefijo/diminutivo de >= 3 letras (ej. "Alex" vs "Alexis"/"Alejandro", "Mari" vs "Maria", "Jovi" vs "Jovita")
  const minLen = Math.min(firstA.length, firstB.length)
  if (minLen >= 3 && (firstA.startsWith(firstB) || firstB.startsWith(firstA))) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }
  const minPhonLen = Math.min(phonA.length, phonB.length)
  if (minPhonLen >= 3 && (phonA.startsWith(phonB) || phonB.startsWith(phonA))) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  // 5. Distancia de edición muy corta (ej. "Maria" vs "Mario", "Jovita" vs "Jovana", "Juan" vs "Juana", "Luis" vs "Luisa")
  const rawDist = levenshteinDistance(firstA, firstB)
  const phonDist = levenshteinDistance(phonA, phonB)

  if (minLen >= 4 && (rawDist <= 1 || phonDist <= 1)) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  if (minLen >= 5 && rawDist <= 2 && phonA[0] === phonB[0]) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  return { confusable: false, reason: null }
}

/**
 * Determina si una orden no fue recogida por ningún chofer en 2 horas o más (>= 120 minutos).
 */
export function isOrderUnclaimedByDriver(params: {
  openedDate?: string | null
  packedAt?: string | null
  handedAt?: string | null
  status?: string | null
  isScheduledFuture?: boolean
  nowMs?: number
}): boolean {
  const { openedDate, packedAt, handedAt, status, isScheduledFuture, nowMs = Date.now() } = params
  if (isScheduledFuture) return false
  if (status === 'DELIVERED' || status === 'released' || handedAt) return false
  if (status === 'UNCLAIMED_2H' || status === 'unclaimed') return true

  const openedMs = openedDate ? new Date(openedDate).getTime() : NaN
  if (Number.isFinite(openedMs) && openedMs > nowMs) return false
  const packedMs = packedAt ? new Date(packedAt).getTime() : NaN
  const referenceMs = Number.isFinite(openedMs) ? openedMs : packedMs

  if (!Number.isFinite(referenceMs)) return false
  return nowMs - referenceMs >= UNCLAIMED_DRIVER_TIMEOUT_MS
}

/**
 * Cambia automáticamente el estatus en base de datos a UNCLAIMED_2H para todas las órdenes
 * no entregadas (sin chofer) que hayan cumplido 2 horas o más desde su apertura o empaque.
 */
export async function autoExpireUnclaimedAudits(
  storeId?: number,
  nowMs: number = Date.now()
): Promise<number> {
  try {
    let query = supabaseAdmin
      .from('delivery_packing_audits')
      .select('id, status, order_opened_at, packed_at, handed_at, created_at')
      .in('status', ['PENDING_MATCH', 'MATCHED', 'PACKED_AND_SEALED'])
      .is('handed_at', null)

    if (storeId && storeId > 0) {
      query = query.eq('store_id', storeId)
    }

    const { data: candidates, error } = await query
    if (error || !candidates?.length) return 0

    const expiredIds = candidates
      .filter(row =>
        isOrderUnclaimedByDriver({
          openedDate: row.order_opened_at || row.packed_at || row.created_at,
          packedAt: row.packed_at,
          handedAt: row.handed_at,
          status: row.status,
          nowMs
        })
      )
      .map(row => row.id)

    if (expiredIds.length === 0) return 0

    await supabaseAdmin
      .from('delivery_packing_audits')
      .update({
        status: 'UNCLAIMED_2H' as AuditStatus,
        updated_at: new Date(nowMs).toISOString()
      })
      .in('id', expiredIds)

    return expiredIds.length
  } catch {
    return 0
  }
}

/**
 * Extrae la Clave Oficial de la Orden de cada plataforma (Uber Eats, DoorDash, Grubhub, Toast) desde Toast API
 */
export function extractPlatformOrderIdentity(params: {
  platform: DeliveryPlatform
  displayNumber: string
  tabName?: string | null
  firstName?: string | null
  lastName?: string | null
  fullName?: string | null
  email?: string | null
  phone?: string | null
  deliveryNotes?: string | null
}): PlatformOrderIdentity {
  const ticket = String(params.displayNumber || 'S/N').trim()
  const tab = String(params.tabName || '').trim()
  const rawFirst = String(params.firstName || '').trim()
  const rawLast = String(params.lastName || '').trim()
  const email = String(params.email || '').trim()
  const phone = String(params.phone || '').trim()
  const notes = String(params.deliveryNotes || '').trim()

  // Detectar pista de chofer asignado en notas de Uber Eats ("Driver Pin: 31902213 (Jessica)")
  const driverMatch = notes.match(/Driver Pin:\s*\d+\s*\(([^)]+)\)/i)
  const assignedDriverHint = driverMatch ? driverMatch[1].trim() : null

  // Limpiar nombre del cliente quitando prefijos y claves pegadas
  let cleanFirst = rawFirst
  let ueCodeFromFirst = ''
  if (cleanFirst.toUpperCase().startsWith('UE-')) {
    const withoutPrefix = cleanFirst.slice(3).trim()
    const trailingHex = withoutPrefix.match(/^([a-zA-Z\s.'-]+?)([A-Z0-9]{5})$/i)
    if (trailingHex) {
      cleanFirst = trailingHex[1].trim()
      ueCodeFromFirst = trailingHex[2].toUpperCase()
    } else {
      cleanFirst = withoutPrefix
    }
  } else if (cleanFirst.toLowerCase().startsWith('pickup-')) {
    cleanFirst = cleanFirst.slice(7).trim()
  }

  const platformLabel =
    params.platform === 'DOORDASH'
      ? 'DoorDash'
      : params.platform === 'UBER_EATS'
      ? 'Uber Eats'
      : params.platform === 'GRUBHUB'
      ? 'Grubhub'
      : 'Online'

  const tabCustomerFallback = tab
    .replace(/^\s*UBER[-_\s]*[A-Z0-9]{4,8}\b\s*/i, '')
    .replace(/^\s*(DD|SF|CAV)\s+[a-f0-9]{6,10}\b\s*/i, '')
    .replace(/^\s*Grubhub\s*#?\d+\s*/i, '')
    .replace(/^pickup-\s*/i, '')
    .trim()

  const cleanCustomerName =
    [cleanFirst, rawLast].filter(Boolean).join(' ').trim() ||
    String(params.fullName || '').trim() ||
    tabCustomerFallback ||
    `Cliente ${platformLabel}`

  const maskedCustomerName = maskCustomerName(cleanCustomerName)

  if (params.platform === 'UBER_EATS') {
    const tabMatch = tab.match(/\bUBER[-_\s]*([A-Z0-9]{4,8})\b/i)
    const emailMatch = email.match(/ubersupport([a-z0-9]{4,8})@/i)
    const code = (tabMatch?.[1] || ueCodeFromFirst || emailMatch?.[1] || '').toUpperCase()
    if (code) {
      return {
        platformOrderKey: code,
        shortOrderKey: code,
        cleanCustomerName,
        maskedCustomerName,
        assignedDriverHint
      }
    }
    return {
      platformOrderKey: `#${ticket}`,
      shortOrderKey: `#${ticket}`,
      cleanCustomerName,
      maskedCustomerName,
      assignedDriverHint
    }
  }

  if (params.platform === 'DOORDASH') {
    const tabMatch = tab.match(/^\s*(DD|SF|CAV)\s+([a-f0-9]{6,10})\b/i)
    const emailMatch = email.match(/orders_([a-f0-9]{8})-/i)
    const prefix = (tabMatch?.[1] || 'DD').toUpperCase()
    const code = (tabMatch?.[2] || emailMatch?.[1] || '').toUpperCase()
    if (code) {
      return {
        platformOrderKey: `${prefix} ${code}`,
        shortOrderKey: code,
        cleanCustomerName,
        maskedCustomerName,
        assignedDriverHint
      }
    }
    return {
      platformOrderKey: `DD #${ticket}`,
      shortOrderKey: `QR #${ticket}`,
      cleanCustomerName,
      maskedCustomerName,
      assignedDriverHint
    }
  }

  if (params.platform === 'GRUBHUB') {
    const ghMatch = tab.match(/Grubhub\s*#?(\d{6,20})/i)
    const ghNum = ghMatch?.[1] || ''
    if (ghNum) {
      return {
        platformOrderKey: `GH #${ghNum}`,
        shortOrderKey: `#${ghNum.slice(-4)}`,
        cleanCustomerName,
        maskedCustomerName,
        assignedDriverHint
      }
    }
    return {
      platformOrderKey: `GH #${ticket}`,
      shortOrderKey: `#${ticket}`,
      cleanCustomerName,
      maskedCustomerName,
      assignedDriverHint
    }
  }

  const sfOrDdInTab = tab.match(/^\s*(DD|SF)\s+([a-f0-9]{6,10})\b/i)
  if (sfOrDdInTab) {
    const prefix = sfOrDdInTab[1].toUpperCase()
    const code = sfOrDdInTab[2].toUpperCase()
    return {
      platformOrderKey: `${prefix} ${code}`,
      shortOrderKey: code,
      cleanCustomerName,
      maskedCustomerName,
      assignedDriverHint
    }
  }

  const digits = phone.replace(/\D/g, '')
  const last4 = digits.length >= 4 ? digits.slice(-4) : ''
  return {
    platformOrderKey: last4 ? `TOAST #${ticket} (${last4})` : `TOAST #${ticket}`,
    shortOrderKey: last4 ? `#${ticket}•${last4}` : `#${ticket}`,
    cleanCustomerName,
    maskedCustomerName,
    assignedDriverHint
  }
}

/**
 * Resuelve la fecha/hora real de apertura de la orden en Toast POS.
 * Corrige el bug de medianoche de DoorDash/Toast donde `openedDate` viene truncado a `00:01:00.000+0000` UTC
 * (7 horas en el pasado respecto a Los Ángeles), mientras que `createdDate` y `selections[].createdDate`
 * conservan el timestamp real en que entró el pedido al restaurante.
 */
export function resolveEffectiveOrderOpenedDate(rawOrder: any, fallbackIso?: string | null): string {
  const candidates: number[] = []
  const pushValid = (val: unknown) => {
    if (!val) return
    const ms = new Date(String(val)).getTime()
    if (Number.isFinite(ms) && ms > 0) {
      candidates.push(ms)
    }
  }

  pushValid(rawOrder?.openedDate)
  pushValid(rawOrder?.createdDate)

  const checks = Array.isArray(rawOrder?.checks) ? rawOrder.checks : []
  for (const chk of checks) {
    pushValid(chk?.openedDate)
    pushValid(chk?.createdDate)
    if (Array.isArray(chk?.selections)) {
      for (const sel of chk.selections) {
        if (!sel?.voided) {
          pushValid(sel?.createdDate)
        }
      }
    }
  }

  if (candidates.length === 0) {
    if (fallbackIso) {
      const fbMs = new Date(fallbackIso).getTime()
      if (Number.isFinite(fbMs) && fbMs > 0) return new Date(fbMs).toISOString()
    }
    return new Date().toISOString()
  }

  return new Date(Math.max(...candidates)).toISOString()
}

/**
 * Calcula el tiempo real de preparación en KDS desde que llega la orden (createdDate/openedDate)
 * hasta que el cocinero borra la orden del KDS (fulfillmentStatus === 'READY' -> modifiedDate).
 * Nota operativa: En Toast, las bebidas (Large Piña, Jamaica, Horchata, Champurrado) no van a la pantalla KDS de cocina
 * y permanecen en 'SENT', mientras que los platillos cambian a 'READY' en el segundo exacto en que el cocinero borra la orden.
 */
export function extractKdsTiming(rawOrder: any): KdsTimingInfo {
  const openedDate = resolveEffectiveOrderOpenedDate(rawOrder)
  const checks = Array.isArray(rawOrder?.checks) ? rawOrder.checks : []
  const selections: any[] = []
  for (const chk of checks) {
    if (Array.isArray(chk?.selections)) {
      for (const sel of chk.selections) {
        if (!sel?.voided) selections.push(sel)
      }
    }
  }

  if (selections.length === 0) {
    return {
      kdsStatus: 'READY',
      kdsSentAt: openedDate,
      kdsReadyAt: openedDate,
      kdsPrepSeconds: 0
    }
  }

  const createdTimestamps = selections
    .map(s => (s?.createdDate ? new Date(s.createdDate).getTime() : NaN))
    .filter(t => Number.isFinite(t) && t > 0)

  const openedMs = new Date(openedDate).getTime()
  const minCreatedMs = createdTimestamps.length > 0 ? Math.min(...createdTimestamps) : NaN
  const sentMs =
    Number.isFinite(openedMs) && Number.isFinite(minCreatedMs)
      ? Math.max(openedMs, minCreatedMs)
      : Number.isFinite(minCreatedMs)
      ? minCreatedMs
      : Number.isFinite(openedMs)
      ? openedMs
      : Date.now()

  const kdsSentAt = new Date(sentMs).toISOString()

  // Separar platillos de cocina vs bebidas de mostrador (las bebidas no pasan por el KDS del cocinero)
  const foodSelections = selections.filter(s => {
    const name = s?.displayName || s?.itemGroup?.name || ''
    return !isHighRiskBeverage(name)
  })

  // Si la orden es únicamente de bebidas (sin platillos de cocina), pasa directo a la cajera
  if (foodSelections.length === 0) {
    return {
      kdsStatus: 'READY',
      kdsSentAt,
      kdsReadyAt: kdsSentAt,
      kdsPrepSeconds: 0
    }
  }

  const readyFoodSelections = foodSelections.filter(
    s => String(s?.fulfillmentStatus || '').toUpperCase() === 'READY'
  )
  const pendingFoodSelections = foodSelections.filter(s => {
    const st = String(s?.fulfillmentStatus || '').toUpperCase()
    return st === 'SENT' || st === 'NEW' || st === 'HOLD'
  })

  // Si aún hay platillos de cocina en SENT/NEW/HOLD y no todos han salido del KDS
  if (pendingFoodSelections.length > 0 && readyFoodSelections.length < foodSelections.length) {
    return {
      kdsStatus: 'IN_KITCHEN',
      kdsSentAt,
      kdsReadyAt: null,
      kdsPrepSeconds: null
    }
  }

  const readySource = readyFoodSelections.length > 0 ? readyFoodSelections : foodSelections
  const modifiedTimestamps = readySource
    .map(s => (s?.modifiedDate ? new Date(s.modifiedDate).getTime() : NaN))
    .filter(t => Number.isFinite(t) && t > 0)

  const readyMs = modifiedTimestamps.length > 0 ? Math.max(...modifiedTimestamps) : sentMs
  const rawPrepSec = Math.round((readyMs - sentMs) / 1000)
  const kdsPrepSeconds = Number.isFinite(rawPrepSec) ? Math.max(0, Math.min(7200, rawPrepSec)) : 0

  return {
    kdsStatus: 'READY',
    kdsSentAt,
    kdsReadyAt: new Date(Math.max(sentMs, readyMs)).toISOString(),
    kdsPrepSeconds
  }
}

/**
 * Detecta si una orden de Toast está programada para el futuro (`approvalStatus === 'FUTURE'`
 * o `promisedDate / estimatedFulfillmentDate > now + 15 min` sin platillos disparados al KDS).
 * En cuanto Toast la envía a cocina (`APPROVED` / platillos en `SENT` o `READY`), deja de ser futura
 * y pasa automáticamente al flujo normal de PREPARACIÓN / EMPACANDO.
 */
export function resolveScheduledFutureInfo(
  rawOrder: any,
  nowMs: number = Date.now()
): { isScheduledFuture: boolean; scheduledFor: string | null } {
  const approvalStatus = String(rawOrder?.approvalStatus || '').trim().toUpperCase()
  const checks = Array.isArray(rawOrder?.checks) ? rawOrder.checks : []
  const nonVoidedSelections: any[] = []
  for (const chk of checks) {
    if (Array.isArray(chk?.selections)) {
      for (const sel of chk.selections) {
        if (!sel?.voided) nonVoidedSelections.push(sel)
      }
    }
  }

  const foodSelections = nonVoidedSelections.filter(s => {
    const name = s?.displayName || s?.itemGroup?.name || ''
    return !isHighRiskBeverage(name)
  })
  const checkSelections = foodSelections.length > 0 ? foodSelections : nonVoidedSelections
  const anyFiredOrReady = checkSelections.some(s => {
    const st = String(s?.fulfillmentStatus || '').trim().toUpperCase()
    return st === 'SENT' || st === 'READY' || st === 'FULFILLED'
  })

  if (anyFiredOrReady) {
    return { isScheduledFuture: false, scheduledFor: null }
  }

  const candidateRaw =
    rawOrder?.promisedDate ||
    rawOrder?.estimatedFulfillmentDate ||
    rawOrder?.openedDate ||
    null
  const candidateMs = candidateRaw ? new Date(candidateRaw).getTime() : NaN
  const scheduledIso = Number.isFinite(candidateMs) ? new Date(candidateMs).toISOString() : null

  const isFutureByApproval = approvalStatus === 'FUTURE'
  const isFutureByTime = Number.isFinite(candidateMs) && candidateMs - nowMs > 15 * 60 * 1000

  if (isFutureByApproval || isFutureByTime) {
    return { isScheduledFuture: true, scheduledFor: scheduledIso }
  }
  return { isScheduledFuture: false, scheduledFor: null }
}

export function areQuickChecksComplete(checks: Partial<DeliveryQuickChecks> | null | undefined): boolean {
  return !!(
    checks?.foodComplete &&
    checks?.drinksComplete &&
    checks?.bagCountCorrect &&
    checks?.bagSealed
  )
}

export function calculateDeliveryRisk(params: {
  hasRefrigeratedBeverages: boolean
  totalItemsCount: number
  confirmedBagCount: number
  cateringBoxCount?: number
}): { level: DeliveryRiskLevel; reasons: string[]; evidencePolicy: EvidencePolicy } {
  const reasons: string[] = []
  if (params.hasRefrigeratedBeverages) reasons.push('BEBIDA_REFRIGERADA')
  if (params.totalItemsCount >= 8) reasons.push('ORDEN_GRANDE')
  if (params.confirmedBagCount > 1) reasons.push('MULTIPLES_BOLSAS')
  if (Number(params.cateringBoxCount || 0) > 0) reasons.push('CAJA_CATERING')
  const level: DeliveryRiskLevel = reasons.length > 0 ? 'HIGH' : 'NORMAL'
  return { level, reasons, evidencePolicy: level === 'HIGH' ? 'SEALED_BAG' : 'NONE' }
}

/**
 * Obtiene el ID de compañía de RONOS para una tienda de Tacos Gavilan
 */
export function getRonosCompanyId(storeId: number): number {
  const match = RONOS_STORES_MAP.find(s => s.tegStoreId === storeId)
  return match?.ronosCompanyId || 34 // Default Lynwood / Corporativo
}

export interface ActiveRonosRosterEmployee {
  employeeUserId: number
  employeeId: number | null
  firstName: string
  lastName: string
  fullName: string
  pin: string
  jobTitle: string
}

interface LiveRonosRosterCacheEntry {
  companyId: number
  weekId: number
  employees: ActiveRonosRosterEmployee[]
  timestamp: number
  isLiveFromRonos: boolean
}

const LIVE_RONOS_ROSTER_TTL_MS = 2 * 60 * 1000 // 2 minutos de caché en memoria para padrón en vivo de RONOS
const FALLBACK_RONOS_ROSTER_TTL_MS = 60 * 1000 // 60 segundos de caché en RAM para respaldo de Supabase si falla RONOS API
const liveRonosRosterCache = new Map<number, LiveRonosRosterCacheEntry>()

/**
 * Sincroniza en tiempo real el padrón de colaboradores activos de una sucursal directamente desde RONOS API
 * (`WorkWeek/AdminGetWeekByWeekId` con `showInactive: 0`), garantizando que:
 *   1. Nuevos ingresos (new hires) y cambios de PIN estén disponibles de inmediato (incluso con 0 horas acumuladas).
 *   2. Bajas / inactivos (terminated employees) sean excluidos inmediatamente y nunca puedan iniciar sesión con registros de semanas pasadas.
 *   3. La caché `ronos_employee_timecards_cache` de la semana en curso se mantenga sincronizada sin sobrescribir horas auditadas.
 */
export async function syncStoreRonosRoster(
  companyId: number,
  forceRefresh = false
): Promise<LiveRonosRosterCacheEntry> {
  const cached = liveRonosRosterCache.get(companyId)
  if (!forceRefresh && cached) {
    const ttlMs = cached.isLiveFromRonos ? LIVE_RONOS_ROSTER_TTL_MS : FALLBACK_RONOS_ROSTER_TTL_MS
    if (Date.now() - cached.timestamp < ttlMs) {
      return cached
    }
  }

  const todayBiz = getBusinessDateYmdLA()
  let currentWeekId = 0

  try {
    const weeks = await getRonosWeeks(companyId, forceRefresh)
    if (weeks && weeks.length > 0) {
      const matchingWeek = weeks.find(w => {
        const s = w.startDate?.substring(0, 10) || ''
        const e = w.endDate?.substring(0, 10) || ''
        return s <= todayBiz && todayBiz <= e
      }) || weeks[0]
      currentWeekId = Number(matchingWeek?.weekId || 0)
    }

    if (currentWeekId > 0) {
      const rawEmployees = await getRonosWeekEmployees(companyId, currentWeekId)
      const activeEmployees: ActiveRonosRosterEmployee[] = []

      for (const emp of rawEmployees || []) {
        if (!emp || emp.active === false) continue
        const employeeUserId = Number(emp.employeeUserId || emp.userId || emp.id || 0)
        if (employeeUserId <= 0) continue

        const firstName = String(emp.firstName || '').trim()
        const lastName = String(emp.lastName || '').trim()
        const fullName = `${firstName} ${lastName}`.trim() || String(emp.fullName || `Empleado #${employeeUserId}`).trim()
        const pin = String(emp.pin || '').trim()
        const jobTitle = String(emp.title || emp.jobTitle || 'Colaborador').trim()
        const employeeId = Number(emp.employeeId || emp.empId || 0) || null

        if (pin) {
          activeEmployees.push({
            employeeUserId,
            employeeId,
            firstName,
            lastName,
            fullName,
            pin,
            jobTitle
          })
        }
      }

      if (activeEmployees.length > 0) {
        // Sincronizar de forma segura la semana actual en ronos_employee_timecards_cache
        // (agregando nuevos ingresos, actualizando PINs y limpiando bajas de la semana actual sin horas)
        Promise.resolve().then(async () => {
          try {
            const { data: existingWeekRows } = await supabaseAdmin
              .from('ronos_employee_timecards_cache')
              .select('employee_user_id, pin, full_name, job_title, total_weekly_hours')
              .eq('company_id', companyId)
              .eq('week_id', currentWeekId)

            const existingMap = new Map<number, any>()
            for (const row of existingWeekRows || []) {
              existingMap.set(Number(row.employee_user_id), row)
            }

            const activeUserIds = new Set<number>(activeEmployees.map(e => e.employeeUserId))
            const newRowsToInsert: any[] = []

            for (const emp of activeEmployees) {
              const existing = existingMap.get(emp.employeeUserId)
              if (!existing) {
                newRowsToInsert.push({
                  company_id: companyId,
                  week_id: currentWeekId,
                  employee_user_id: emp.employeeUserId,
                  employee_id: emp.employeeId,
                  full_name: emp.fullName,
                  first_name: emp.firstName,
                  last_name: emp.lastName,
                  pin: emp.pin,
                  job_title: emp.jobTitle,
                  regular_hours: 0,
                  overtime_hours: 0,
                  double_time_hours: 0,
                  total_weekly_hours: 0,
                  meal_penalty_count: 0,
                  broken_hours: false,
                  active: true,
                  updated_at: new Date().toISOString()
                })
              } else if (
                String(existing.pin || '').trim() !== emp.pin ||
                String(existing.full_name || '').trim() !== emp.fullName ||
                String(existing.job_title || '').trim() !== emp.jobTitle
              ) {
                await supabaseAdmin
                  .from('ronos_employee_timecards_cache')
                  .update({
                    pin: emp.pin,
                    full_name: emp.fullName,
                    first_name: emp.firstName,
                    last_name: emp.lastName,
                    job_title: emp.jobTitle,
                    updated_at: new Date().toISOString()
                  })
                  .eq('company_id', companyId)
                  .eq('week_id', currentWeekId)
                  .eq('employee_user_id', emp.employeeUserId)
              }
            }

            if (newRowsToInsert.length > 0) {
              await supabaseAdmin
                .from('ronos_employee_timecards_cache')
                .upsert(newRowsToInsert, { onConflict: 'company_id,week_id,employee_user_id' })
            }

            // Si un empleado fue dado de baja en la semana actual y no tiene horas acumuladas, retirarlo de la caché de la semana actual
            const terminatedIdsInCurrentWeek = Array.from(existingMap.keys()).filter(uid => !activeUserIds.has(uid))
            for (const termUid of terminatedIdsInCurrentWeek) {
              const row = existingMap.get(termUid)
              if (Number(row?.total_weekly_hours || 0) === 0) {
                await supabaseAdmin
                  .from('ronos_employee_timecards_cache')
                  .delete()
                  .eq('company_id', companyId)
                  .eq('week_id', currentWeekId)
                  .eq('employee_user_id', termUid)
              }
            }
          } catch (syncErr: any) {
            console.warn('[DeliveryArmor RONOS Sync] Advertencia sincronizando caché de semana actual:', syncErr?.message)
          }
        })

        const entry: LiveRonosRosterCacheEntry = {
          companyId,
          weekId: currentWeekId,
          employees: activeEmployees,
          timestamp: Date.now(),
          isLiveFromRonos: true
        }
        liveRonosRosterCache.set(companyId, entry)
        return entry
      }
    }
  } catch (liveErr: any) {
    console.warn(`[DeliveryArmor RONOS Sync] Advertencia consultando RONOS en vivo para companyId=${companyId}: ${liveErr?.message}. Usando respaldo de la semana más reciente en Supabase.`)
  }

  // Respaldo de emergencia (SOLO si la API de RONOS tuvo una caída momentánea de red):
  // Consultar ÚNICAMENTE la semana más reciente (latest week_id) de esta sucursal, NUNCA semanas históricas antiguas.
  const { data: latestWeekRow } = await supabaseAdmin
    .from('ronos_employee_timecards_cache')
    .select('week_id')
    .eq('company_id', companyId)
    .order('week_id', { ascending: false })
    .limit(1)

  const fallbackWeekId = currentWeekId || Number(latestWeekRow?.[0]?.week_id || 0)
  const fallbackEmployees: ActiveRonosRosterEmployee[] = []

  if (fallbackWeekId > 0) {
    const { data: cachedRows } = await supabaseAdmin
      .from('ronos_employee_timecards_cache')
      .select('employee_user_id, employee_id, first_name, last_name, full_name, pin, job_title')
      .eq('company_id', companyId)
      .eq('week_id', fallbackWeekId)

    for (const r of cachedRows || []) {
      const uid = Number(r.employee_user_id || 0)
      const pin = String(r.pin || '').trim()
      if (uid > 0 && pin) {
        fallbackEmployees.push({
          employeeUserId: uid,
          employeeId: r.employee_id ? Number(r.employee_id) : null,
          firstName: String(r.first_name || '').trim(),
          lastName: String(r.last_name || '').trim(),
          fullName: String(r.full_name || `Empleado #${uid}`).trim(),
          pin,
          jobTitle: String(r.job_title || 'Colaborador').trim()
        })
      }
    }
  }

  const fallbackEntry: LiveRonosRosterCacheEntry = {
    companyId,
    weekId: fallbackWeekId,
    employees: fallbackEmployees,
    timestamp: Date.now(),
    isLiveFromRonos: false
  }
  liveRonosRosterCache.set(companyId, fallbackEntry)
  return fallbackEntry
}

/**
 * Valida un PIN de 4 dígitos sincronizando en tiempo real contra el personal ACTIVO de RONOS para la tienda.
 * - Garantiza que los nuevos ingresos (new hires) puedan ingresar de inmediato (haciendo refresh en vivo si no están en memoria).
 * - Garantiza que las bajas (terminated employees) sean rechazadas inmediatamente al validar siempre contra el padrón activo de la semana actual en RONOS.
 */
export async function verifyRonosPin(storeId: number, pin: string): Promise<{
  valid: boolean
  employeeUserId?: number
  fullName?: string
  jobTitle?: string
  error?: string
}> {
  const cleanPin = String(pin || '').trim()
  if (!/^\d{4}$/.test(cleanPin)) {
    return { valid: false, error: 'El PIN debe contener exactamente 4 dígitos.' }
  }

  const companyId = getRonosCompanyId(storeId)

  try {
    // 1. Consultar el padrón activo de RONOS de esta sucursal (semana actual)
    let storeRoster = await syncStoreRonosRoster(companyId, false)
    let localMatch = storeRoster.employees.find(e => e.pin === cleanPin)

    // Si no está en la caché de 2 minutos, forzar consulta EN VIVO a RONOS API por si es un nuevo ingreso recién registrado o cambio de PIN
    if (!localMatch) {
      storeRoster = await syncStoreRonosRoster(companyId, true)
      localMatch = storeRoster.employees.find(e => e.pin === cleanPin)
    }

    if (localMatch) {
      return {
        valid: true,
        employeeUserId: localMatch.employeeUserId,
        fullName: localMatch.fullName,
        jobTitle: localMatch.jobTitle || 'Colaborador'
      }
    }

    // 2. Si no pertenece a la sucursal local, verificar si es un supervisor o colaborador flotante ACTIVO en otra sucursal.
    //    IMPORTANTE: Para impedir que una baja histórica entre por otra tienda, se valida en vivo contra el padrón actual de esa otra sucursal en RONOS.
    const { data: candidateRows } = await supabaseAdmin
      .from('ronos_employee_timecards_cache')
      .select('company_id, week_id')
      .eq('pin', cleanPin)
      .neq('company_id', companyId)
      .order('week_id', { ascending: false })
      .limit(5)

    const candidateCompanyIds = new Set<number>()
    for (const row of candidateRows || []) {
      const cid = Number(row.company_id || 0)
      if (cid > 0 && cid !== companyId) {
        candidateCompanyIds.add(cid)
      }
    }
    // Incluir siempre Corporativo / Lynwood (#34) por si un supervisor nuevo aún no está en caché
    if (companyId !== 34) {
      candidateCompanyIds.add(34)
    }

    for (const otherCompanyId of Array.from(candidateCompanyIds)) {
      let otherRoster = await syncStoreRonosRoster(otherCompanyId, false)
      let floatingMatch = otherRoster.employees.find(e => e.pin === cleanPin)
      if (!floatingMatch) {
        otherRoster = await syncStoreRonosRoster(otherCompanyId, true)
        floatingMatch = otherRoster.employees.find(e => e.pin === cleanPin)
      }
      if (floatingMatch) {
        return {
          valid: true,
          employeeUserId: floatingMatch.employeeUserId,
          fullName: floatingMatch.fullName,
          jobTitle: floatingMatch.jobTitle || 'Colaborador (Transferido)'
        }
      }
    }

    return { valid: false, error: 'PIN no encontrado o colaborador inactivo en el padrón actual de RONOS.' }
  } catch (err: any) {
    console.error('Error validando PIN de RONOS:', err)
    return { valid: false, error: 'Error de conexión con el padrón de RONOS.' }
  }
}

export const PIN_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutos sin actividad

export interface ActiveStorePinSession {
  storeId: number
  sessionToken: string
  employeeUserId: number
  employeeName: string
  jobTitle: string
  startedAt: string
  lastActivityAt: string
  expiresAt: string
}

const activeSessionMemoryCache = new Map<number, ActiveStorePinSession>()

function getStoreSessionRowId(storeId: number): string {
  return `delivery_armor_session_store_${storeId}`
}

/**
 * Obtiene la sesión única activa de PIN para una sucursal desde PostgreSQL.
 * Si ya cumplió 10 minutos sin actividad, devuelve null.
 */
export async function getActiveStorePinSession(storeId: number): Promise<ActiveStorePinSession | null> {
  try {
    const rowId = getStoreSessionRowId(storeId)
    const { data, error } = await supabaseAdmin
      .from('order_ready_settings')
      .select('updated_by')
      .eq('id', rowId)
      .maybeSingle()

    if (error || !data || !data.updated_by) {
      activeSessionMemoryCache.delete(storeId)
      return null
    }
    const parsed = JSON.parse(data.updated_by) as ActiveStorePinSession
    if (!parsed || !parsed.sessionToken || new Date(parsed.expiresAt).getTime() <= Date.now()) {
      activeSessionMemoryCache.delete(storeId)
      return null
    }
    activeSessionMemoryCache.set(storeId, parsed)
    return parsed
  } catch {
    const mem = activeSessionMemoryCache.get(storeId)
    if (mem && new Date(mem.expiresAt).getTime() > Date.now()) return mem
    return null
  }
}

/**
 * Registra una nueva sesión exclusiva de PIN para una sucursal.
 * Sobreescribe e invalida inmediatamente cualquier otra sesión abierta en esa misma tienda (no puede haber 2 sesiones abiertas).
 */
export async function registerExclusiveStorePinSession(params: {
  storeId: number
  employeeUserId: number
  employeeName: string
  jobTitle: string
}): Promise<ActiveStorePinSession> {
  const now = Date.now()
  const sessionToken =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${params.storeId}-${now}-${Math.random().toString(36).slice(2, 10)}`

  const session: ActiveStorePinSession = {
    storeId: params.storeId,
    sessionToken,
    employeeUserId: params.employeeUserId,
    employeeName: params.employeeName,
    jobTitle: params.jobTitle,
    startedAt: new Date(now).toISOString(),
    lastActivityAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PIN_INACTIVITY_TIMEOUT_MS).toISOString()
  }

  activeSessionMemoryCache.set(params.storeId, session)

  try {
    const rowId = getStoreSessionRowId(params.storeId)
    await supabaseAdmin
      .from('order_ready_settings')
      .upsert(
        {
          id: rowId,
          voice: 'Kore',
          voice_language: 'bilingual',
          updated_by: JSON.stringify(session),
          updated_at: new Date(now).toISOString()
        },
        { onConflict: 'id' }
      )
  } catch (err) {
    console.warn('No se pudo persistir sesión exclusiva en PostgreSQL:', err)
  }

  return session
}

/**
 * Valida que el sessionToken siga siendo la única sesión activa de la tienda y renueva los 10 minutos por actividad.
 */
export async function touchActiveStorePinSession(
  storeId: number,
  sessionToken: string
): Promise<{
  valid: boolean
  replacedBy?: string
  expired?: boolean
  session?: ActiveStorePinSession
}> {
  const current = await getActiveStorePinSession(storeId)
  if (!current) {
    return { valid: false, expired: true }
  }
  if (current.sessionToken !== sessionToken) {
    return {
      valid: false,
      replacedBy: current.employeeName
    }
  }
  const now = Date.now()
  const updated: ActiveStorePinSession = {
    ...current,
    lastActivityAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PIN_INACTIVITY_TIMEOUT_MS).toISOString()
  }
  activeSessionMemoryCache.set(storeId, updated)
  try {
    const rowId = getStoreSessionRowId(storeId)
    await supabaseAdmin
      .from('order_ready_settings')
      .upsert(
        {
          id: rowId,
          voice: 'Kore',
          voice_language: 'bilingual',
          updated_by: JSON.stringify(updated),
          updated_at: new Date(now).toISOString()
        },
        { onConflict: 'id' }
      )
  } catch {
    // ignore transient DB failure
  }
  return { valid: true, session: updated }
}

/**
 * Cierra la sesión activa de la sucursal únicamente si coincide con el sessionToken que solicita el cierre.
 */
export async function clearActiveStorePinSession(storeId: number, sessionToken?: string): Promise<boolean> {
  try {
    const current = await getActiveStorePinSession(storeId)
    if (current && sessionToken && current.sessionToken !== sessionToken) {
      // Otra persona ya inició sesión; no borrar la nueva sesión activa
      return false
    }
    activeSessionMemoryCache.delete(storeId)
    const rowId = getStoreSessionRowId(storeId)
    await supabaseAdmin.from('order_ready_settings').delete().eq('id', rowId)
    return true
  } catch {
    return false
  }
}

/**
 * Detecta si un ítem corresponde a una bebida o producto refrigerado/líquido que requiere atención de la cajera
 */
/**
 * Consolida y formatea modificadores de un artículo Toast para Entrega Blindada.
 * - Ignora modificadores anulados (`voided: true`).
 * - Consolida repetidos (ej. 4× `Asada (1 lb)` -> `4× Asada (1 lb) → 4 lb`).
 * - En Fiesta Platters ordena: carnes base → extra carne → aguas base → extra agua → tortillas → notas.
 * - Normaliza acentos (NFD) para que `Piña` y `Maíz` clasifiquen exactamente igual que `Pina` y `Maiz`.
 */
export function formatDeliveryOrderModifiers(selName: string, rawModifiers: any[] | null | undefined): string[] {
  if (!Array.isArray(rawModifiers) || rawModifiers.length === 0) return []
  const isFiestaPlatterItem = /\b(15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40)\s*people\b|\bfiesta\s+platter/i.test(selName)
  const grouped = new Map<string, { name: string; count: number }>()
  for (const m of rawModifiers) {
    if (!m || m.voided) continue
    const modName = String(m.displayName || m.name || '').trim()
    if (!modName) continue
    const addQty = Number.isFinite(Number(m.quantity)) && Number(m.quantity) > 0 ? Number(m.quantity) : 1
    const key = modName.toLowerCase()
    const prev = grouped.get(key)
    if (prev) {
      prev.count += addQty
    } else {
      grouped.set(key, { name: modName, count: addQty })
    }
  }

  const entries = Array.from(grouped.values())
  if (isFiestaPlatterItem) {
    const modPriority = (label: string): number => {
      const l = label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      if (/\bextra\s+\d+(?:\.\d+)?\s*lbs?\b/.test(l)) return 2
      if (/\b(asada|pollo|chicken|pastor|cabeza|lengua|buche|chorizo|carnitas)\b/.test(l)) return 1
      if (/\bextra\s+gallons?\b/.test(l)) return 4
      if (/\b(horchata|jamaica|tamarindo|pina)\b/.test(l)) return 3
      if (/\b(maiz|harina|corn|flour)\b/.test(l)) return 5
      return 6
    }
    entries.sort((a, b) => modPriority(a.name) - modPriority(b.name))
  }

  const modifiersList: string[] = []
  for (const { name: modName, count } of entries) {
    const portionLbMatch = isFiestaPlatterItem ? modName.match(/\((\d+(?:\.\d+)?)\s*lbs?\)/i) : null
    const extraLbMatch = isFiestaPlatterItem ? modName.match(/\bextra\s+(\d+(?:\.\d+)?)\s*lbs?\b/i) : null
    const unitLbs = portionLbMatch
      ? Number(portionLbMatch[1])
      : extraLbMatch
        ? Number(extraLbMatch[1])
        : 0
    if (unitLbs > 0) {
      const totalLbs = Math.round(unitLbs * count * 100) / 100
      const prefix = count > 1 ? `${count}× ` : ''
      modifiersList.push(`${prefix}${modName} → ${totalLbs} lb`)
    } else {
      const qtyStr = count > 1 ? ` (x${count})` : ''
      modifiersList.push(`${modName}${qtyStr}`)
    }
  }
  return modifiersList
}

export function isHighRiskBeverage(name: string): boolean {
  const n = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  return (
    n.includes('horchata') ||
    n.includes('jamaica') ||
    n.includes('tamarindo') ||
    n.includes('pina') ||
    n.includes('pineapple') ||
    n.includes('fresa') ||
    n.includes('limon') ||
    n.includes('lemonade') ||
    n.includes('lemon') ||
    n.includes('limeade') ||
    n.includes('melon') ||
    n.includes('sandia') ||
    n.includes('pepino') ||
    n.includes('mango') ||
    n.includes('guayaba') ||
    n.includes('champurrado') ||
    n.includes('atole') ||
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
    n.includes('agua') ||
    n.includes('water') ||
    n.includes('drink') ||
    n.includes('jugo') ||
    n.includes('coffee') ||
    n.includes('cafe') ||
    n.includes('iced tea') ||
    n.includes('sweet tea') ||
    n.includes('mineral') ||
    n.includes('topo chico')
  )
}

/**
 * Clasifica la plataforma de entrega de acuerdo a la Dining Option, Delivery Service y tabName de Toast
 */
export function classifyPlatform(
  diningOptionName: string,
  deliveryService?: string,
  source?: string,
  tabOrCustomerHint?: string
): DeliveryPlatform {
  const full = `${diningOptionName} ${deliveryService || ''} ${source || ''} ${tabOrCustomerHint || ''}`.toLowerCase()
  const hint = (tabOrCustomerHint || '').trim()

  if (full.includes('doordash') || full.includes('dash') || /\bdd\s+[0-9a-f]{4,}/i.test(hint)) {
    return 'DOORDASH'
  }
  if (
    full.includes('uber') ||
    full.includes('eats') ||
    full.includes('postmates') ||
    /\buber[0-9a-f]{4,}/i.test(hint) ||
    /\bue-[a-z]/i.test(hint)
  ) {
    return 'UBER_EATS'
  }
  if (full.includes('grubhub') || full.includes('grub')) {
    return 'GRUBHUB'
  }
  if (full.includes('toast online') || full.includes('online ordering') || full.includes('curbside') || full.includes('toast delivery')) {
    return 'TOAST_ONLINE'
  }
  return 'OTHER'
}

/**
 * Determina si una orden pertenece estrictamente a una plataforma de delivery o pedido online.
 * Excluye explícitamente órdenes de mostrador presencial ('To Go'), comedor ('For Here'), kioskos y teléfono.
 */
export function isDeliveryPlatform(
  diningOptionName: string,
  deliveryService?: string,
  source?: string,
  tabOrCustomerHint?: string
): boolean {
  const p = classifyPlatform(diningOptionName, deliveryService, source, tabOrCustomerHint)
  return p !== 'OTHER'
}

const diningOptionsCache = new Map<string, { at: number; map: Record<string, string> }>()
const toastRawOrdersCache = new Map<string, { at: number; orders: any[] }>()
const toastRawOrdersInflight = new Map<string, Promise<any[]>>()
const fetchOffPremiseInflight = new Map<
  string,
  Promise<{ orders: OffPremiseOrder[]; storeName: string; businessDate: string }>
>()
const lastKnownAuditsByGuid = new Map<string, any>()
const lastBuiltOrdersByStoreCache = new Map<string, { at: number; orders: OffPremiseOrder[] }>()
const storeMetaCache = new Map<number, { at: number; store: { id: number; name: string; external_id: string } }>()
const lastAutoExpireByStore = new Map<number, number>()
const lastL2CacheWriteByKey = new Map<string, number>()
const STORE_META_CACHE_TTL_MS = 60 * 60 * 1000 // 1 hora en RAM para metadatos estáticos de sucursal
const AUTO_EXPIRE_THROTTLE_MS = 120_000 // 120 segundos por sucursal para barrido DB de UNCLAIMED_2H
const L2_CACHE_WRITE_THROTTLE_MS = 60_000 // 60 segundos por sucursal para escritura L2 en Supabase
const TOAST_RAW_CACHE_TTL_MS = 4500 // 4.5 segundos para detectar de inmediato cuando el cocinero borra del KDS sin causar 429 en Toast API

function getStoreOrdersL2CacheRowId(storeId: number, modeKey: string): string {
  return `delivery_armor_l2_orders_${storeId}_${modeKey}`
}

async function saveStoreOrdersL2Cache(storeId: number, modeKey: string, orders: OffPremiseOrder[]): Promise<void> {
  try {
    const rowId = getStoreOrdersL2CacheRowId(storeId, modeKey)
    const snapshot = orders.slice(0, 60)
    await supabaseAdmin.from('order_ready_settings').upsert(
      {
        id: rowId,
        voice: 'Kore',
        voice_language: 'bilingual',
        updated_at: new Date().toISOString(),
        updated_by: JSON.stringify({ at: Date.now(), orders: snapshot })
      },
      { onConflict: 'id' }
    )
  } catch {
    // Non-blocking L2 cache write
  }
}

async function loadStoreOrdersL2Cache(storeId: number, modeKey: string): Promise<OffPremiseOrder[] | null> {
  try {
    const rowId = getStoreOrdersL2CacheRowId(storeId, modeKey)
    const { data, error } = await supabaseAdmin
      .from('order_ready_settings')
      .select('updated_by')
      .eq('id', rowId)
      .maybeSingle()
    if (error || !data?.updated_by) return null
    const parsed = JSON.parse(data.updated_by)
    if (!parsed || !Array.isArray(parsed.orders)) return null
    // Válido hasta por 15 minutos como respaldo ante rate-limit 429 en instancias serverless frías
    if (Date.now() - Number(parsed.at || 0) > 15 * 60 * 1000) return null
    return parsed.orders as OffPremiseOrder[]
  } catch {
    return null
  }
}

async function toastArmorFetchWithAuthRetry(
  url: string,
  storeExternalId: string,
  currentToken: string,
  timeoutMs: number = TOAST_ARMOR_FETCH_TIMEOUT_MS
): Promise<{ res: Response; token: string }> {
  let activeToken = currentToken
  let res = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${activeToken}`,
      'Toast-Restaurant-External-ID': storeExternalId
    }
  })

  if (res.status === 401) {
    console.warn(`[delivery-armor] Toast 401 Unauthorized (${storeExternalId}) — renovando token y reintentando 1 vez...`)
    invalidateAuthToken(activeToken)
    try {
      const freshToken = await getAuthToken(true)
      if (freshToken) {
        activeToken = freshToken
        res = await fetch(url, {
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: `Bearer ${activeToken}`,
            'Toast-Restaurant-External-ID': storeExternalId
          }
        })
      }
    } catch (refreshErr) {
      console.warn('[delivery-armor] Error renovando token Toast tras 401:', refreshErr)
    }
  }

  return { res, token: activeToken }
}

/**
 * Consulta las opciones de comedor (Dining Options) de Toast de forma dinámica (Protocolo Toast API)
 */
async function fetchDiningOptionsMap(
  token: string,
  storeExternalId: string
): Promise<{ map: Record<string, string>; token: string }> {
  const cached = diningOptionsCache.get(storeExternalId)
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) {
    return { map: cached.map, token }
  }
  let activeToken = token
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const attemptRes = await toastArmorFetchWithAuthRetry(
        `${getToastApiHost()}/config/v2/diningOptions`,
        storeExternalId,
        activeToken,
        TOAST_ARMOR_FETCH_TIMEOUT_MS
      )
      activeToken = attemptRes.token
      const res = attemptRes.res
      if (!res.ok) {
        if (attempt === 0) {
          await new Promise(r => setTimeout(r, 300))
          continue
        }
        return { map: cached?.map || {}, token: activeToken }
      }
      const data = await res.json()
      const map: Record<string, string> = {}
      if (Array.isArray(data)) {
        data.forEach((opt: any) => {
          if (opt.guid && opt.name) {
            map[opt.guid] = opt.name
          }
        })
      }
      if (Object.keys(map).length > 0) {
        diningOptionsCache.set(storeExternalId, { at: Date.now(), map })
        return { map, token: activeToken }
      }
    } catch {
      if (attempt === 0) {
        await new Promise(r => setTimeout(r, 300))
      }
    }
  }
  return { map: cached?.map || {}, token: activeToken }
}

/**
 * Obtiene la fecha laboral en formato YYYY-MM-DD en horario America/Los_Angeles (Regla de las 6:00 AM a 5:59 AM)
 */
export function getBusinessDateYmdLA(dateInput: Date | string | number = new Date()): string {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput)
  if (Number.isNaN(d.getTime())) {
    return getBusinessDateYmdLA(new Date())
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  }).formatToParts(d)

  const year = Number(parts.find(p => p.type === 'year')?.value || 1970)
  const month = Number(parts.find(p => p.type === 'month')?.value || 1)
  const day = Number(parts.find(p => p.type === 'day')?.value || 1)
  const rawHour = Number(parts.find(p => p.type === 'hour')?.value || 0)
  const hour = rawHour === 24 ? 0 : rawHour

  const utcDate = new Date(Date.UTC(year, month - 1, day))
  if (hour < 6) {
    utcDate.setUTCDate(utcDate.getUTCDate() - 1)
  }

  const y = utcDate.getUTCFullYear()
  const m = String(utcDate.getUTCMonth() + 1).padStart(2, '0')
  const dt = String(utcDate.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${dt}`
}

/**
 * Obtiene la fecha de negocio actual de Toast en horario Los Ángeles (Regla de las 6:00 AM)
 */
export function getToastBusinessDate(date: Date = new Date()): string {
  return getBusinessDateYmdLA(date).replace(/-/g, '')
}

/**
 * Limpia cachés en memoria del módulo Blindaje Delivery (usado en pruebas automatizadas).
 */
export function resetDeliveryArmorLocalCache(): void {
  diningOptionsCache.clear()
  toastRawOrdersCache.clear()
  toastRawOrdersInflight.clear()
  fetchOffPremiseInflight.clear()
  lastKnownAuditsByGuid.clear()
  lastBuiltOrdersByStoreCache.clear()
  storeMetaCache.clear()
  lastAutoExpireByStore.clear()
  lastL2CacheWriteByKey.clear()
}

/**
 * Extrae y normaliza las órdenes de entrega y para llevar (Off-Premise) de Toast con su contenido completo.
 * Deduplica peticiones simultáneas por (storeId, modeKey) vía `fetchOffPremiseInflight` para evitar ráfagas
 * duplicadas de consultas a Toast API y `delivery_packing_audits` en Supabase `ci_small`.
 */
export async function fetchOffPremiseOrders(storeId: number, targetBusinessDate?: string): Promise<{
  orders: OffPremiseOrder[]
  storeName: string
  businessDate: string
}> {
  const inflightKey = `${storeId}:${targetBusinessDate || 'LIVE'}`
  const existingInflight = fetchOffPremiseInflight.get(inflightKey)
  if (existingInflight) {
    return existingInflight
  }

  let runPromise: Promise<{ orders: OffPremiseOrder[]; storeName: string; businessDate: string }> | null = null
  runPromise = fetchOffPremiseOrdersInternal(storeId, targetBusinessDate).finally(() => {
    if (fetchOffPremiseInflight.get(inflightKey) === runPromise) {
      fetchOffPremiseInflight.delete(inflightKey)
    }
  })
  fetchOffPremiseInflight.set(inflightKey, runPromise)
  return runPromise
}

async function fetchOffPremiseOrdersInternal(storeId: number, targetBusinessDate?: string): Promise<{
  orders: OffPremiseOrder[]
  storeName: string
  businessDate: string
}> {
  // 1. Buscar metadatos de la tienda (caché 1h en RAM para evitar queries redundantes a `stores`)
  const nowLookupMs = Date.now()
  const cachedStoreMeta = storeMetaCache.get(storeId)
  let store: { id: number; name: string; external_id: string }
  if (cachedStoreMeta && nowLookupMs - cachedStoreMeta.at < STORE_META_CACHE_TTL_MS) {
    store = cachedStoreMeta.store
  } else {
    const { data: dbStore, error: sErr } = await supabaseAdmin
      .from('stores')
      .select('id, name, external_id')
      .eq('id', storeId)
      .single()

    if (sErr || !dbStore || !dbStore.external_id) {
      throw new Error(`Sucursal ID ${storeId} no encontrada o sin external_id configurado.`)
    }
    store = { id: Number(dbStore.id), name: String(dbStore.name), external_id: String(dbStore.external_id) }
    storeMetaCache.set(storeId, { at: nowLookupMs, store })
  }

  const initialToken = await getAuthToken()
  if (!initialToken) {
    throw new Error('No se pudo autenticar con Toast API (token no disponible).')
  }
  let activeToken = initialToken
  const businessDate = targetBusinessDate || getToastBusinessDate()

  // 2. Mapeo dinámico de Dining Options (con auto-reintento 401 y timeout)
  const diningResult = await fetchDiningOptionsMap(activeToken, store.external_id)
  const diningOptionsMap = diningResult.map
  activeToken = diningResult.token

  // 3. Consultar órdenes en Toast API con ventana móvil en tiempo real (últimos 180 min) para cubrir el cambio automático a las 2 horas sin paginar desde las 6 AM ni truncar en la orden #200 por rate-limit
  const modeKey = targetBusinessDate || 'LIVE'
  const cacheKey = `${store.external_id}:${modeKey}`
  const nowMs = Date.now()
  const cachedRaw = toastRawOrdersCache.get(cacheKey)

  let rawOrders: any[] = []
  let toastRateLimitedOrFailed = false
  if (cachedRaw && nowMs - cachedRaw.at < TOAST_RAW_CACHE_TTL_MS) {
    rawOrders = cachedRaw.orders
  } else {
    let inflightJob = toastRawOrdersInflight.get(cacheKey)
    if (!inflightJob) {
      inflightJob = (async () => {
        const fetched: any[] = []
        let page = 1
        const maxPages = targetBusinessDate ? 20 : 5
        let abortedByError = false

        const endInstant = new Date()
        const startInstant = new Date(endInstant.getTime() - 180 * 60 * 1000)
        const formatToastIso = (d: Date) => d.toISOString().replace('Z', '+0000')
        const toastHost = getToastApiHost()

        while (page <= maxPages) {
          const ordersUrl = targetBusinessDate
            ? `${toastHost}/orders/v2/ordersBulk?businessDate=${businessDate}&pageSize=100&page=${page}`
            : `${toastHost}/orders/v2/ordersBulk?startDate=${encodeURIComponent(
                formatToastIso(startInstant)
              )}&endDate=${encodeURIComponent(formatToastIso(endInstant))}&pageSize=100&page=${page}`

          let fetchAttempt = await toastArmorFetchWithAuthRetry(
            ordersUrl,
            store.external_id,
            activeToken,
            TOAST_ARMOR_FETCH_TIMEOUT_MS
          )
          activeToken = fetchAttempt.token
          let oRes = fetchAttempt.res

          // Si Toast devuelve 429 (OpenResty rate-limit de 1s) o error transitorio 5xx:
          // Si ya tenemos caché en memoria en esta instancia, usarla al instante sin bloquear;
          // si la instancia está fría, esperar 780ms (para cruzar la ventana de 1s de OpenResty) y reintentar.
          if (!oRes.ok) {
            if (cachedRaw?.orders?.length) {
              abortedByError = true
              return cachedRaw.orders
            }
            await new Promise(r => setTimeout(r, 780))
            fetchAttempt = await toastArmorFetchWithAuthRetry(
              ordersUrl,
              store.external_id,
              activeToken,
              TOAST_ARMOR_FETCH_TIMEOUT_MS
            )
            activeToken = fetchAttempt.token
            oRes = fetchAttempt.res
          }

          if (!oRes.ok) {
            console.warn(`[delivery-armor] ordersBulk HTTP ${oRes.status} para storeId=${storeId} (página ${page})`)
            abortedByError = true
            toastRateLimitedOrFailed = true
            // CRÍTICO: Toast ordena ordersBulk de la más vieja (page 1) a la más reciente (page 2+).
            // Si falla page 1 o page 2+ por rate-limit 429, JAMÁS lanzar error 500 con HTML de OpenResty a la tableta;
            // usar caché en memoria L1 o caer al caché compartido L2 en Supabase.
            if (cachedRaw?.orders?.length) {
              return cachedRaw.orders
            }
            return []
          }

          const chunk: any[] = await oRes.json()
          if (!Array.isArray(chunk) || chunk.length === 0) break
          fetched.push(...chunk)

          if (chunk.length < 100) break
          page++
        }

        if (!abortedByError) {
          toastRawOrdersCache.set(cacheKey, { at: Date.now(), orders: fetched })
        }
        return fetched
      })().finally(() => {
        toastRawOrdersInflight.delete(cacheKey)
      })
      toastRawOrdersInflight.set(cacheKey, inflightJob)
    }
    rawOrders = await inflightJob
  }

  // 4. Cambiar automáticamente a UNCLAIMED_2H las auditorías que cumplan >= 2 horas sin ser recogidas (throttled 120s/sucursal)
  const lastAutoExpireAt = lastAutoExpireByStore.get(storeId) || 0
  if (nowMs - lastAutoExpireAt >= AUTO_EXPIRE_THROTTLE_MS) {
    lastAutoExpireByStore.set(storeId, nowMs)
    await autoExpireUnclaimedAudits(storeId, nowMs)
  }

  // Si esta instancia serverless estaba fría y Toast devolvió 429, recuperar las órdenes desde el caché compartido L2 en Supabase
  // e hidratarlas con sus auditorías en vivo de delivery_packing_audits para que la tableta opere sin interrupción ni banners de error.
  if (rawOrders.length === 0 && toastRateLimitedOrFailed) {
    const l1Built = lastBuiltOrdersByStoreCache.get(cacheKey)?.orders
    const fallbackBaseOrders =
      l1Built && l1Built.length > 0 ? l1Built : await loadStoreOrdersL2Cache(storeId, modeKey)

    if (fallbackBaseOrders && fallbackBaseOrders.length > 0) {
      const fbGuids = Array.from(new Set(fallbackBaseOrders.map(o => o.orderGuid).filter(Boolean)))
      const fbAuditsMap = new Map<string, any>()
      for (const [guid, cachedAudit] of lastKnownAuditsByGuid.entries()) {
        if (Number(cachedAudit?.store_id) === storeId) {
          fbAuditsMap.set(guid, cachedAudit)
        }
      }
      for (let i = 0; i < fbGuids.length; i += DELIVERY_AUDIT_IN_CHUNK_SIZE) {
        const fbChunk = fbGuids.slice(i, i + DELIVERY_AUDIT_IN_CHUNK_SIZE)
        const { data: fbAudits } = await supabaseAdmin
          .from('delivery_packing_audits')
          .select(DELIVERY_AUDIT_SELECT_COLUMNS)
          .eq('store_id', storeId)
          .in('toast_order_guid', fbChunk)
        if (fbAudits) {
          fbAudits.forEach((a: any) => {
            lastKnownAuditsByGuid.set(a.toast_order_guid, a)
            fbAuditsMap.set(a.toast_order_guid, a)
          })
        }
      }
      const hydratedFallback: OffPremiseOrder[] = fallbackBaseOrders.map(baseOrder => {
        const existingAudit = fbAuditsMap.get(baseOrder.orderGuid)
        const isUnclaimed2h = isOrderUnclaimedByDriver({
          openedDate: baseOrder.openedDate,
          packedAt: existingAudit?.packed_at,
          handedAt: existingAudit?.handed_at,
          status: existingAudit?.status,
          isScheduledFuture: !!baseOrder.isScheduledFuture,
          nowMs
        })
        return {
          ...baseOrder,
          audit: existingAudit
            ? {
                id: existingAudit.id,
                status:
                  isUnclaimed2h && existingAudit.status !== 'DELIVERED'
                    ? 'UNCLAIMED_2H'
                    : existingAudit.status,
                matchedItems: Array.isArray(existingAudit.matched_items) ? existingAudit.matched_items : [],
                matchCompleted: !!existingAudit.match_completed,
                photoOpenUrl: existingAudit.photo_open_url,
                photoSealedUrl: existingAudit.photo_sealed_url,
                packerName: existingAudit.packer_ronos_name,
                packedAt: existingAudit.packed_at,
                handedByName: existingAudit.handed_by_ronos_name,
                handedAt: existingAudit.handed_at,
                driverName: existingAudit.driver_name || baseOrder.assignedDriverHint || null,
                driverConfirmed: existingAudit.driver_confirmed,
                quickChecks: existingAudit.quick_checks || undefined,
                expectedBagCount:
                  existingAudit.expected_bag_count == null ? 1 : Number(existingAudit.expected_bag_count),
                confirmedBagCount:
                  existingAudit.confirmed_bag_count == null ? null : Number(existingAudit.confirmed_bag_count),
                cateringBoxCount: Number(
                  existingAudit.catering_box_count ?? existingAudit.quick_checks?.cateringBoxCount ?? 0
                ),
                riskLevel: existingAudit.risk_level || 'NORMAL',
                riskReasons: Array.isArray(existingAudit.risk_reasons) ? existingAudit.risk_reasons : [],
                evidencePolicy: existingAudit.evidence_policy || 'NONE',
                courierVerificationMethod: existingAudit.courier_verification_method || null,
                courierOrderReference: existingAudit.courier_order_reference || null,
                livePickupConfirmed: !!existingAudit.live_pickup_confirmed
              }
            : baseOrder.audit
        }
      })
      return {
        orders: hydratedFallback,
        storeName: store.name,
        businessDate
      }
    }
  }

  const auditsMap = new Map<string, any>()
  // Precargar respaldo en memoria de la tienda para que un hipo momentáneo de red NUNCA regrese una orden entregada a EMPACANDO
  for (const [guid, cachedAudit] of lastKnownAuditsByGuid.entries()) {
    if (Number(cachedAudit?.store_id) === storeId) {
      auditsMap.set(guid, cachedAudit)
    }
  }

  const rawOrderGuids = Array.from(
    new Set(rawOrders.map((o: any) => String(o?.guid || '').trim()).filter(Boolean))
  )

  // Consultar exactamente las auditorías de los GUIDs presentes en rawOrders (evita el techo de 1,000 filas de PostgREST y omite JSONB pesado items_json)
  for (let i = 0; i < rawOrderGuids.length; i += DELIVERY_AUDIT_IN_CHUNK_SIZE) {
    const chunkGuids = rawOrderGuids.slice(i, i + DELIVERY_AUDIT_IN_CHUNK_SIZE)
    let { data: chunkAudits, error: chunkErr } = await supabaseAdmin
      .from('delivery_packing_audits')
      .select(DELIVERY_AUDIT_SELECT_COLUMNS)
      .eq('store_id', storeId)
      .in('toast_order_guid', chunkGuids)

    if (chunkErr) {
      await new Promise(r => setTimeout(r, 250))
      const retryRes = await supabaseAdmin
        .from('delivery_packing_audits')
        .select(DELIVERY_AUDIT_SELECT_COLUMNS)
        .eq('store_id', storeId)
        .in('toast_order_guid', chunkGuids)
      chunkAudits = retryRes.data
      chunkErr = retryRes.error
    }

    if (!chunkErr && Array.isArray(chunkAudits)) {
      chunkAudits.forEach(a => {
        if (a?.toast_order_guid) {
          auditsMap.set(a.toast_order_guid, a)
          lastKnownAuditsByGuid.set(a.toast_order_guid, a)
        }
      })
    } else if (chunkErr && auditsMap.size === 0) {
      // Si la instancia estaba fría y falló la lectura de auditorías en Supabase tras reintentar,
      // abortar este poll para que la tableta conserve su estado actual y JAMÁS muestre órdenes ya entregadas como pendientes.
      throw new Error(`Error temporal leyendo auditorías de entrega: ${chunkErr.message}`)
    }
  }

  // 5. Filtrar órdenes relevantes (excluir comedor Dine-In tradicional)
  const offPremiseOrders: OffPremiseOrder[] = []

  for (const o of rawOrders) {
    if (o.deleted) continue
    const existingAudit = auditsMap.get(o.guid)
    if (o.voided && !existingAudit) continue

    const openedRaw = resolveEffectiveOrderOpenedDate(o, existingAudit?.order_opened_at)
    const openedMs = openedRaw ? new Date(openedRaw).getTime() : NaN

    // En modo en vivo (tableta), conservar toda orden abierta en las últimas 3 horas (incluso si cruza el corte de las 6:00 AM, ej. 5:45 AM -> 6:05 AM) y descartar órdenes viejas que Toast actualiza por cierre de lote/propinas
    if (!targetBusinessDate) {
      if (Number.isFinite(openedMs)) {
        if (nowMs - openedMs > 180 * 60 * 1000 && !existingAudit) {
          continue
        }
      } else if (o.businessDate && String(o.businessDate) !== businessDate) {
        continue
      }
    }

    const dGuid = o.diningOption?.guid || o.checks?.[0]?.diningOption?.guid || ''
    const dName = diningOptionsMap[dGuid] || o.diningOption?.name || 'Mostrador'
    const deliveryService = o.deliveryService?.name || ''
    const source = typeof o.source === 'string' ? o.source : (o.source?.name || '')
    const firstCheck = o.checks?.[0] || {}
    const custObj = o.customer || firstCheck.customer || {}
    const tabOrCustomerHint = `${firstCheck.tabName || ''} ${custObj.firstName || ''} ${custObj.name || ''}`

    // EL MÓDULO ES ESTRICTAMENTE DELIVERY: Descartar todo lo presencial (For Here, To Go, Kiosk, Phone)
    if (!isDeliveryPlatform(dName, deliveryService, source, tabOrCustomerHint)) {
      continue
    }

    const platform = classifyPlatform(dName, deliveryService, source, tabOrCustomerHint)

    // Extraer datos reales del cliente y la Clave Oficial de la Plataforma desde checks[0].tabName y customer
    const displayNumStr = String(o.displayNumber || o.orderNumber || 'S/N')

    const identity = extractPlatformOrderIdentity({
      platform,
      displayNumber: displayNumStr,
      tabName: firstCheck.tabName,
      firstName: custObj.firstName,
      lastName: custObj.lastName,
      fullName: custObj.name,
      email: custObj.email,
      phone: custObj.phone,
      deliveryNotes: o.deliveryInfo?.notes
    })

    const kds = extractKdsTiming(o)

    // Extraer productos y modificadores
    const items: OrderItemDetail[] = []
    const checks = o.checks || []

    checks.forEach((chk: any, checkIndex: number) => {
      const selections = chk.selections || []
      selections.forEach((sel: any, idx: number) => {
        const selName = sel.displayName || sel.itemGroup?.name || 'Artículo'
        const modifiersList = formatDeliveryOrderModifiers(selName, sel.modifiers)

        items.push({
          id: sel.guid || `${o.guid}:check_${checkIndex}:item_${idx}`,
          displayName: selName,
          quantity: Number.isFinite(Number(sel.quantity)) ? Math.max(0, Number(sel.quantity)) : 1,
          price: Number(sel.price || 0),
          modifiers: modifiersList,
          isHighRiskDrink: isHighRiskBeverage(selName)
        })
      })
    })

    if (items.length === 0) continue

    const scheduledInfo = resolveScheduledFutureInfo(o, nowMs)
    const isUnclaimed2h = isOrderUnclaimedByDriver({
      openedDate: openedRaw,
      packedAt: existingAudit?.packed_at,
      handedAt: existingAudit?.handed_at,
      status: existingAudit?.status,
      isScheduledFuture: scheduledInfo.isScheduledFuture,
      nowMs
    })

    // Si Toast actualizó el nombre del repartidor posteriormente (ej. Uber Eats en deliveryInfo.notes "Driver Pin: ... (Nombre)")
    // y nuestra auditoría no tenía nombre o tenía un placeholder genérico, sincronizarlo automáticamente en DB.
    const currentAuditDriver = (existingAudit?.driver_name || '').trim()
    const isGenericDriverPlaceholder =
      !currentAuditDriver ||
      currentAuditDriver.toLowerCase() === 'chofer verificado' ||
      currentAuditDriver.toLowerCase() === 'repartidor verificado'
    const resolvedDriverName =
      isGenericDriverPlaceholder && identity.assignedDriverHint
        ? identity.assignedDriverHint
        : existingAudit?.driver_name || identity.assignedDriverHint || null

    if (existingAudit?.id && isGenericDriverPlaceholder && identity.assignedDriverHint) {
      existingAudit.driver_name = identity.assignedDriverHint
      supabaseAdmin
        .from('delivery_packing_audits')
        .update({
          driver_name: identity.assignedDriverHint,
          updated_at: new Date().toISOString()
        })
        .eq('id', existingAudit.id)
        .then(() => {})
    }

    offPremiseOrders.push({
      orderGuid: o.guid,
      displayNumber: displayNumStr,
      storeId,
      storeName: store.name,
      platform,
      diningOptionGuid: dGuid,
      diningOptionName: dName,
      customerName: identity.cleanCustomerName,
      maskedCustomerName: identity.maskedCustomerName,
      platformOrderKey: identity.platformOrderKey,
      shortOrderKey: identity.shortOrderKey,
      assignedDriverHint: identity.assignedDriverHint,
      openedDate: openedRaw,
      isScheduledFuture: scheduledInfo.isScheduledFuture,
      scheduledFor: scheduledInfo.scheduledFor,
      kdsStatus: kds.kdsStatus,
      kdsSentAt: kds.kdsSentAt,
      kdsReadyAt: kds.kdsReadyAt,
      kdsPrepSeconds: kds.kdsPrepSeconds,
      isVoided: !!o.voided,
      items,
      totalItemsCount: items.reduce((acc, curr) => acc + curr.quantity, 0),
      audit: existingAudit
        ? {
            id: existingAudit.id,
            status:
              isUnclaimed2h && existingAudit.status !== 'DELIVERED'
                ? 'UNCLAIMED_2H'
                : existingAudit.status,
            matchedItems: Array.isArray(existingAudit.matched_items) ? existingAudit.matched_items : [],
            matchCompleted: !!existingAudit.match_completed,
            photoOpenUrl: existingAudit.photo_open_url,
            photoSealedUrl: existingAudit.photo_sealed_url,
            packerName: existingAudit.packer_ronos_name,
            packedAt: existingAudit.packed_at,
            handedByName: existingAudit.handed_by_ronos_name,
            handedAt: existingAudit.handed_at,
            driverName: resolvedDriverName,
            driverConfirmed: existingAudit.driver_confirmed,
            quickChecks: existingAudit.quick_checks || undefined,
            expectedBagCount:
              existingAudit.expected_bag_count == null ? 1 : Number(existingAudit.expected_bag_count),
            confirmedBagCount:
              existingAudit.confirmed_bag_count == null ? null : Number(existingAudit.confirmed_bag_count),
            cateringBoxCount: Number(
              existingAudit.catering_box_count ?? existingAudit.quick_checks?.cateringBoxCount ?? 0
            ),
            riskLevel: existingAudit.risk_level || 'NORMAL',
            riskReasons: Array.isArray(existingAudit.risk_reasons) ? existingAudit.risk_reasons : [],
            evidencePolicy: existingAudit.evidence_policy || 'NONE',
            courierVerificationMethod: existingAudit.courier_verification_method || null,
            courierOrderReference: existingAudit.courier_order_reference || null,
            livePickupConfirmed: !!existingAudit.live_pickup_confirmed
          }
        : isUnclaimed2h
        ? {
            id: `unclaimed:${o.guid}`,
            status: 'UNCLAIMED_2H',
            matchedItems: [],
            matchCompleted: false,
            photoOpenUrl: null,
            photoSealedUrl: null,
            packerName: null,
            packedAt: null,
            handedByName: null,
            handedAt: null,
            driverName: null,
            driverConfirmed: false,
            expectedBagCount: 1,
            confirmedBagCount: null,
            riskLevel: 'NORMAL',
            riskReasons: [],
            evidencePolicy: 'NONE',
            courierVerificationMethod: null,
            courierOrderReference: null,
            livePickupConfirmed: false
          }
        : undefined
    })
  }

  // Ordenar: órdenes vivas primero (openedDate descendente); programadas al final ordenadas por la más próxima
  offPremiseOrders.sort((a, b) => {
    const aFut = !!a.isScheduledFuture
    const bFut = !!b.isScheduledFuture
    if (aFut !== bFut) return aFut ? 1 : -1
    if (aFut && bFut) {
      return new Date(a.scheduledFor || a.openedDate).getTime() - new Date(b.scheduledFor || b.openedDate).getTime()
    }
    return new Date(b.openedDate).getTime() - new Date(a.openedDate).getTime()
  })

  if (offPremiseOrders.length > 0 && !toastRateLimitedOrFailed) {
    lastBuiltOrdersByStoreCache.set(cacheKey, { at: nowMs, orders: offPremiseOrders })
    const lastL2WriteAt = lastL2CacheWriteByKey.get(cacheKey) || 0
    if (nowMs - lastL2WriteAt >= L2_CACHE_WRITE_THROTTLE_MS) {
      lastL2CacheWriteByKey.set(cacheKey, nowMs)
      void saveStoreOrdersL2Cache(storeId, modeKey, offPremiseOrders)
    }
  }

  return {
    orders: offPremiseOrders,
    storeName: store.name,
    businessDate
  }
}

/**
 * Guarda o actualiza el progreso del checklist de coincidencia y las fotos de evidencia
 */
export async function saveAuditProgress(params: {
  storeId: number
  toastOrderGuid: string
  toastDisplayNumber: string
  platform: DeliveryPlatform
  diningOptionGuid?: string
  diningOptionName?: string
  customerName?: string
  orderOpenedAt?: string
  itemsJson: OrderItemDetail[]
  matchedItems: string[]
  matchCompleted: boolean
  photoOpenUrl?: string | null
  photoSealedUrl?: string | null
  packerRonosUserId?: number
  packerRonosName?: string
  packerPin?: string
  sessionToken?: string
  quickChecks: DeliveryQuickChecks
  expectedBagCount: number
  confirmedBagCount: number
  cateringBoxCount?: number
  riskLevel: DeliveryRiskLevel
  riskReasons: string[]
  evidencePolicy: EvidencePolicy
}): Promise<any> {
  const {
    storeId,
    toastOrderGuid,
    toastDisplayNumber,
    platform,
    diningOptionGuid,
    diningOptionName,
    customerName,
    orderOpenedAt,
    itemsJson,
    matchedItems,
    matchCompleted,
    photoOpenUrl,
    photoSealedUrl,
    packerPin,
    sessionToken,
    quickChecks,
    expectedBagCount,
    confirmedBagCount,
    cateringBoxCount = 0,
    riskLevel,
    riskReasons,
    evidencePolicy
  } = params

  const safeCateringBoxes = Math.floor(Number(cateringBoxCount ?? 0))
  if (!Number.isInteger(safeCateringBoxes) || safeCateringBoxes < 0 || safeCateringBoxes > 20) {
    throw new Error('La cantidad de cajas catering es inválida.')
  }
  if (!Number.isInteger(expectedBagCount) || expectedBagCount < 0 || expectedBagCount > 20) {
    throw new Error('La cantidad esperada de bolsas es inválida.')
  }
  if (confirmedBagCount !== expectedBagCount) {
    throw new Error('La cantidad confirmada de bolsas no coincide con la esperada.')
  }
  if (expectedBagCount + safeCateringBoxes < 1) {
    throw new Error('Debes confirmar al menos 1 bolsa o 1 caja catering antes de dejar lista la orden.')
  }
  if (!areQuickChecksComplete(quickChecks) || !matchCompleted) {
    throw new Error('Debe concluirse el sellado de empaque antes de dejar lista la orden.')
  }
  if (!packerPin) throw new Error('Se requiere el PIN del colaborador responsable.')
  const verifiedPacker = await verifyRonosPin(storeId, packerPin)
  if (!verifiedPacker.valid || !verifiedPacker.employeeUserId || !verifiedPacker.fullName) {
    throw new Error(verifiedPacker.error || 'No fue posible validar al colaborador en RONOS.')
  }

  // NUNCA rechazar ni descartar el guardado del empaque por SESSION_EXPIRED cuando el colaborador tiene un PIN válido de RONOS:
  // Si el token sigue activo lo renovamos; si había expirado en segundo plano, renovamos automáticamente la sesión.
  if (sessionToken) {
    const sessionCheck = await touchActiveStorePinSession(storeId, sessionToken)
    if (!sessionCheck.valid && !sessionCheck.replacedBy) {
      await registerExclusiveStorePinSession({
        storeId,
        employeeUserId: verifiedPacker.employeeUserId,
        employeeName: verifiedPacker.fullName,
        jobTitle: verifiedPacker.jobTitle || 'Colaborador'
      }).catch(() => {})
    }
  }

  const status: AuditStatus = 'PACKED_AND_SEALED'

  const payload: any = {
    store_id: storeId,
    toast_order_guid: toastOrderGuid,
    toast_display_number: toastDisplayNumber,
    platform,
    dining_option_guid: diningOptionGuid || null,
    dining_option_name: diningOptionName || null,
    customer_name: customerName || null,
    order_opened_at: orderOpenedAt || null,
    items_json: itemsJson,
    matched_items: matchedItems,
    match_completed: matchCompleted,
    photo_open_url: photoOpenUrl || null,
    photo_sealed_url: photoSealedUrl || null,
    packer_ronos_user_id: verifiedPacker.employeeUserId,
    packer_ronos_name: verifiedPacker.fullName,
    packer_pin: null,
    quick_checks: {
      ...quickChecks,
      cateringBoxCount: safeCateringBoxes
    },
    expected_bag_count: expectedBagCount,
    confirmed_bag_count: confirmedBagCount,
    catering_box_count: safeCateringBoxes,
    risk_level: riskLevel,
    risk_reasons: riskReasons,
    evidence_policy: evidencePolicy,
    packed_at: new Date().toISOString(),
    status,
    updated_at: new Date().toISOString()
  }

  const { data: existing } = await supabaseAdmin
    .from('delivery_packing_audits')
    .select('id, status')
    .eq('toast_order_guid', toastOrderGuid)
    .maybeSingle()

  if (existing) {
    if (existing.status === 'DELIVERED') {
      throw new Error('DELIVERY_CONFLICT: La orden ya fue liberada al chofer y no puede regresar a empaque.')
    }
    const { data: updated, error } = await supabaseAdmin
      .from('delivery_packing_audits')
      .update(payload)
      .eq('id', existing.id)
      .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
      .single()

    if (error) throw new Error(`Error actualizando auditoría: ${error.message}`)
    if (updated?.toast_order_guid) {
      lastKnownAuditsByGuid.set(updated.toast_order_guid, updated)
    }
    return updated
  } else {
    const { data: inserted, error } = await supabaseAdmin
      .from('delivery_packing_audits')
      .insert(payload)
      .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
      .single()

    if (error) {
      // Protección idempotente ante double-tap / carrera TOCTOU sobre idx_delivery_audits_toast_guid_unique (23505)
      const isUniqueConflict =
        error.code === '23505' ||
        /duplicate key|unique constraint/i.test(String(error.message || ''))
      if (isUniqueConflict) {
        const { data: raceExisting } = await supabaseAdmin
          .from('delivery_packing_audits')
          .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
          .eq('toast_order_guid', toastOrderGuid)
          .maybeSingle()
        if (raceExisting) {
          if (raceExisting.status === 'DELIVERED') {
            throw new Error('DELIVERY_CONFLICT: La orden ya fue liberada al chofer y no puede regresar a empaque.')
          }
          const { data: raceUpdated, error: raceUpdateErr } = await supabaseAdmin
            .from('delivery_packing_audits')
            .update(payload)
            .eq('id', raceExisting.id)
            .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
            .single()
          if (!raceUpdateErr && raceUpdated) {
            if (raceUpdated.toast_order_guid) {
              lastKnownAuditsByGuid.set(raceUpdated.toast_order_guid, raceUpdated)
            }
            return raceUpdated
          }
          return raceExisting
        }
      }
      throw new Error(`Error registrando auditoría: ${error.message}`)
    }
    if (inserted?.toast_order_guid) {
      lastKnownAuditsByGuid.set(inserted.toast_order_guid, inserted)
    }
    return inserted
  }
}

/**
 * Registra la entrega final de la bolsa sellada al repartidor
 */
export async function confirmHandoffToDriver(params: {
  toastOrderGuid: string
  storeId: number
  handedByRonosUserId: number
  handedByRonosName: string
  handedPin: string
  sessionToken?: string
  driverName?: string
  driverConfirmed: boolean
  verificationMethod: CourierVerificationMethod
  courierOrderReference: string
  livePickupConfirmed: boolean
}): Promise<any> {
  const {
    toastOrderGuid,
    storeId,
    handedPin,
    sessionToken,
    driverName,
    driverConfirmed,
    verificationMethod,
    courierOrderReference,
    livePickupConfirmed
  } = params

  const verifiedEmployee = await verifyRonosPin(storeId, handedPin)
  if (!verifiedEmployee.valid || !verifiedEmployee.employeeUserId || !verifiedEmployee.fullName) {
    throw new Error(verifiedEmployee.error || 'No fue posible validar al colaborador en RONOS.')
  }

  // NUNCA descartar ni abortar una entrega al chofer por SESSION_EXPIRED cuando el colaborador tiene un PIN válido de RONOS
  if (sessionToken) {
    const sessionCheck = await touchActiveStorePinSession(storeId, sessionToken)
    if (!sessionCheck.valid && !sessionCheck.replacedBy) {
      await registerExclusiveStorePinSession({
        storeId,
        employeeUserId: verifiedEmployee.employeeUserId,
        employeeName: verifiedEmployee.fullName,
        jobTitle: verifiedEmployee.jobTitle || 'Colaborador'
      }).catch(() => {})
    }
  }
  if (!driverConfirmed || !livePickupConfirmed || !courierOrderReference.trim()) {
    throw new Error('Debe observarse la confirmación en vivo y registrarse la referencia de la orden.')
  }

  const { data: current, error: currentError } = await supabaseAdmin
    .from('delivery_packing_audits')
    .select('id, store_id, status, match_completed, quick_checks, expected_bag_count, confirmed_bag_count, platform, evidence_policy, photo_sealed_url')
    .eq('toast_order_guid', toastOrderGuid)
    .maybeSingle()

  if (currentError || !current) throw new Error('Primero debes concluir el sellado de empaque antes de entregar la orden.')
  if (Number(current.store_id) !== storeId) throw new Error('La orden no pertenece a la sucursal activa.')
  if (current.status === 'DELIVERED') throw new Error('DELIVERY_CONFLICT: La orden ya fue liberada al chofer.')
  if (
    (current.status !== 'PACKED_AND_SEALED' && current.status !== 'UNCLAIMED_2H') ||
    !current.match_completed ||
    !areQuickChecksComplete(current.quick_checks)
  ) {
    throw new Error('Primero debes concluir el sellado de empaque antes de entregar la orden.')
  }
  if (Number(current.expected_bag_count) !== Number(current.confirmed_bag_count)) {
    throw new Error('La cantidad de bolsas no está confirmada.')
  }

  const handedIso = new Date().toISOString()
  const payload = {
    handed_by_ronos_user_id: verifiedEmployee.employeeUserId,
    handed_by_ronos_name: verifiedEmployee.fullName,
    handed_pin: null,
    handed_at: handedIso,
    driver_name: driverName || 'Repartidor Verificado',
    driver_confirmed: driverConfirmed,
    courier_verification_method: verificationMethod,
    courier_order_reference: courierOrderReference.trim().slice(0, 32),
    live_pickup_confirmed: livePickupConfirmed,
    quick_checks: {
      ...(current.quick_checks || {}),
      everDeliveredAt: handedIso,
      everDeliveredBy: verifiedEmployee.fullName
    },
    status: 'DELIVERED' as AuditStatus,
    updated_at: handedIso
  }

  const { data: updated, error } = await supabaseAdmin
    .from('delivery_packing_audits')
    .update(payload)
    .eq('id', current.id)
    .in('status', ['PACKED_AND_SEALED', 'UNCLAIMED_2H'])
    .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
    .maybeSingle()

  if (error) throw new Error(`Error confirmando entrega de orden: ${error.message}`)
  if (!updated) {
    // Protección idempotente ante double-tap concurrente desde tableta Android (evita PGRST116 -> HTTP 500)
    const { data: latestRow } = await supabaseAdmin
      .from('delivery_packing_audits')
      .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
      .eq('id', current.id)
      .maybeSingle()
    if (latestRow?.status === 'DELIVERED') {
      const handedMs = latestRow.handed_at ? Date.parse(latestRow.handed_at) : NaN
      const isRecentSameEmployee =
        Number(latestRow.handed_by_ronos_user_id) === Number(verifiedEmployee.employeeUserId) &&
        Number.isFinite(handedMs) &&
        Date.now() - handedMs <= 60_000
      if (isRecentSameEmployee) {
        if (latestRow.toast_order_guid) {
          lastKnownAuditsByGuid.set(latestRow.toast_order_guid, latestRow)
        }
        return latestRow
      }
      throw new Error('DELIVERY_CONFLICT: La orden ya fue liberada al chofer.')
    }
    throw new Error('DELIVERY_CONFLICT: El estado de la orden cambió antes de confirmar la entrega. Actualiza la pantalla.')
  }
  if (updated?.toast_order_guid) {
    lastKnownAuditsByGuid.set(updated.toast_order_guid, updated)
  }
  return updated
}

/**
 * Reabre una orden marcada como DELIVERED por accidente y la regresa al estante activo en estado PACKED_AND_SEALED (LISTA)
 */
export async function reopenDeliveredAudit(params: {
  toastOrderGuid?: string
  orderGuid?: string
  storeId: number
  pin?: string
  sessionToken?: string
  reopenedByEmployee?: {
    id: number
    fullName: string
    jobTitle?: string
    storeId: number
  }
}): Promise<any> {
  const { storeId, pin, sessionToken, reopenedByEmployee } = params
  const toastOrderGuid = params.toastOrderGuid || params.orderGuid || ''

  if (!reopenedByEmployee) {
    if (!pin) throw new Error('Se requiere el PIN del colaborador para reabrir la orden.')
    const verifiedEmployee = await verifyRonosPin(storeId, pin)
    if (!verifiedEmployee.valid || !verifiedEmployee.employeeUserId || !verifiedEmployee.fullName) {
      throw new Error(verifiedEmployee.error || 'No fue posible validar al colaborador en RONOS.')
    }
    if (sessionToken) {
      const sessionCheck = await touchActiveStorePinSession(storeId, sessionToken)
      if (!sessionCheck.valid && !sessionCheck.replacedBy) {
        await registerExclusiveStorePinSession({
          storeId,
          employeeUserId: verifiedEmployee.employeeUserId,
          employeeName: verifiedEmployee.fullName,
          jobTitle: verifiedEmployee.jobTitle || 'Colaborador'
        }).catch(() => {})
      }
    }
  }

  const { data: current, error: currentError } = await supabaseAdmin
    .from('delivery_packing_audits')
    .select('id, store_id, status, handed_at, quick_checks')
    .eq('toast_order_guid', toastOrderGuid)
    .maybeSingle()

  if (currentError || !current) {
    throw new Error('No se encontró el registro de la orden para reabrir.')
  }
  if (Number(current.store_id) !== storeId) {
    throw new Error('La orden no pertenece a la sucursal activa.')
  }

  const nowIso = new Date().toISOString()
  const { data: updated, error } = await supabaseAdmin
    .from('delivery_packing_audits')
    .update({
      status: 'PACKED_AND_SEALED' as AuditStatus,
      handed_by_ronos_user_id: null,
      handed_by_ronos_name: null,
      handed_pin: null,
      handed_at: null,
      driver_confirmed: false,
      live_pickup_confirmed: false,
      quick_checks: {
        ...(current.quick_checks || {}),
        everDeliveredAt: current.handed_at || current.quick_checks?.everDeliveredAt || nowIso,
        reopenedAt: nowIso
      },
      updated_at: nowIso
    })
    .eq('id', current.id)
    .select(DELIVERY_AUDIT_MUTATION_SELECT_COLUMNS)
    .single()

  if (error) throw new Error(`Error reabriendo orden: ${error.message}`)
  if (updated?.toast_order_guid) {
    lastKnownAuditsByGuid.set(updated.toast_order_guid, updated)
  }
  return updated
}

/**
 * Deshace el Paso 1 (PACKED_AND_SEALED -> regresa la orden a EMPACANDO eliminando el registro prematuro de empaque)
 */
export async function undoPackingAudit(params: {
  toastOrderGuid?: string
  orderGuid?: string
  storeId: number
  pin?: string
  sessionToken?: string
  undoneByEmployee?: {
    id: number
    fullName: string
    jobTitle?: string
    storeId: number
  }
}): Promise<boolean> {
  const { storeId, pin, sessionToken, undoneByEmployee } = params
  const toastOrderGuid = params.toastOrderGuid || params.orderGuid || ''

  if (!undoneByEmployee) {
    if (!pin) throw new Error('Se requiere el PIN del colaborador para deshacer el empaque.')
    const verifiedEmployee = await verifyRonosPin(storeId, pin)
    if (!verifiedEmployee.valid || !verifiedEmployee.employeeUserId || !verifiedEmployee.fullName) {
      throw new Error(verifiedEmployee.error || 'No fue posible validar al colaborador en RONOS.')
    }
    if (sessionToken) {
      const sessionCheck = await touchActiveStorePinSession(storeId, sessionToken)
      if (!sessionCheck.valid && !sessionCheck.replacedBy) {
        await registerExclusiveStorePinSession({
          storeId,
          employeeUserId: verifiedEmployee.employeeUserId,
          employeeName: verifiedEmployee.fullName,
          jobTitle: verifiedEmployee.jobTitle || 'Colaborador'
        }).catch(() => {})
      }
    }
  }

  const { data: current, error: currentError } = await supabaseAdmin
    .from('delivery_packing_audits')
    .select('id, store_id, status, handed_at, quick_checks')
    .eq('toast_order_guid', toastOrderGuid)
    .maybeSingle()

  if (currentError || !current) {
    return true
  }
  if (Number(current.store_id) !== storeId) {
    throw new Error('La orden no pertenece a la sucursal activa.')
  }
  if (current.status === 'DELIVERED' || current.handed_at || current.quick_checks?.everDeliveredAt) {
    throw new Error('Una orden que ya fue entregada no puede regresar a estatus EMPACANDO.')
  }

  const { error } = await supabaseAdmin
    .from('delivery_packing_audits')
    .delete()
    .eq('id', current.id)

  if (error) throw new Error(`Error al regresar la orden a EMPACANDO: ${error.message}`)
  lastKnownAuditsByGuid.delete(toastOrderGuid)
  return true
}

/**
 * Genera el paquete de pruebas formal (Dispute Dossier) listo para copiar o enviar a DoorDash / Uber Eats
 */
export function formatDisputeStatement(audit: any): string {
  const dateFormatted = audit.packed_at 
    ? new Date(audit.packed_at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })
    : new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })

  const itemsList = Array.isArray(audit.items_json)
    ? audit.items_json.map((i: any) => `- ${i.quantity}x ${i.displayName} ($${Number(i.price).toFixed(2)})`).join('\n')
    : 'All ordered items'

  const platformKey = audit.courier_order_reference || audit.quick_checks?.platformOrderKey || `#${audit.toast_display_number || 'N/A'}`
  const kdsSeconds = audit.quick_checks?.kdsPrepSeconds
  const kdsLine = Number.isFinite(Number(kdsSeconds))
    ? `KITCHEN KDS PREP TIME: ${Math.floor(Number(kdsSeconds) / 60)}m ${Number(kdsSeconds) % 60}s (Cleared by Kitchen before Packing)\n`
    : ''
  const isUnclaimed2h = audit.status === 'UNCLAIMED_2H' || audit.status === 'unclaimed'
  const handoffLine = isUnclaimed2h
    ? 'UNCLAIMED BY DRIVER AFTER 2+ HOURS (Auto-status: UNCLAIMED_2H)'
    : `${audit.handed_by_ronos_name || 'Counter Staff'} (Handoff at: ${audit.handed_at || 'Verified'})`

  return `
DISPUTE REPRESENTMENT DOSSIER — TACOS GAVILAN
--------------------------------------------------------------------------------
MERCHANT: Tacos Gavilan (Store #${audit.store_id})
ORDER NUMBER / DISPLAY ID: #${audit.toast_display_number || 'N/A'}
PLATFORM ORDER KEY / CLAVE: ${platformKey}
PLATFORM / CHANNEL: ${audit.platform} (${audit.dining_option_name || 'Delivery'})
${kdsLine}FULFILLMENT TIMESTAMP: ${dateFormatted} PST
VERIFIED PACKER: ${audit.packer_ronos_name || 'Staff Employee'} (RONOS ID #${audit.packer_ronos_user_id || 'N/A'})
HANDOFF AGENT: ${handoffLine}

OFFICIAL DISPUTE STATEMENT:
"This order passed the restaurant's four-point release control for prepared items, beverages, bag count, and seal integrity.
The custody record identifies the responsible restaurant employee and the fulfillment timestamp.${isUnclaimed2h ? '\nNo platform courier arrived to pick up the order within 2 hours of preparation; the system automatically recorded its status as UNCLAIMED_2H (No Courier Pickup After 2+ Hours).' : `\nCourier verification method: ${audit.courier_verification_method || 'not recorded'}; order key verified: ${platformKey}; live pickup confirmation observed: ${audit.live_pickup_confirmed ? 'yes' : 'no'}.`}
${audit.photo_sealed_url ? 'A timestamped photograph of the sealed bag and visible ticket is attached.' : 'No photographic evidence is asserted for this order.'}
We request a review of the error charge against the attached order-level custody evidence."

VERIFIED PACKED ITEMS:
${itemsList}

AVAILABLE EVIDENCE:
1. Sealed bag and ticket: ${audit.photo_sealed_url || 'Not captured / not asserted'}
--------------------------------------------------------------------------------
`.trim()
}
