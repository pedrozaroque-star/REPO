/**
 * @module app/api/inventory/transfers
 * @description API REST oficial para registrar, consultar, confirmar/rechazar y auditar
 *              **Traslados de Mercancía entre Sucursales** (`public.inventory_store_transfers`)
 *              en Tacos Gavilan, con soporte para vales multi-producto (`transfer_group_id` /
 *              `folio_code`), doble candado de confirmación, alertas por campana y correo
 *              corporativo, y balance contable inter-sucursal en USD (Precio Tienda).
 *
 * @businessRules
 * - **Doble candado de confirmación (`Origen ↔ Destino`)**:
 *   * `admin` o `supervisor`: crea traslados directamente en `'confirmed'` (impactan al instante
 *     Orden Diaria, Teórico vs. Físico, Toast vs. Sobrantes y Alertas de Porciones).
 *   * `manager` o `asistente`: crea traslados en `'pending'` y dispara notificación de campana
 *     + correo a la sucursal contraparte (`CC` Supervisor) para confirmar recibo con 1 clic.
 *   * Un usuario de tienda NO puede auto-confirmar un traslado creado por él mismo ni por su misma
 *     sucursal; debe confirmarlo la sucursal contraparte o un Supervisor/Admin.
 * - **Soporte Multi-Producto y Retrocompatibilidad**:
 *   * `POST` acepta tanto `{ items: [{ inventory_item_id, quantity }] }` (hasta 30 líneas en un
 *     mismo vale/viaje) como el formato simple legado `{ inventory_item_id, quantity }`.
 *   * `PATCH` y `DELETE` aceptan tanto `transfer_group_id` (lote completo) como `id` (línea individual).
 * - **Valuación Contable en USD (Servidor)**:
 *   * `unit_cost_usd` se calcula estrictamente en el servidor desde `inventory_items.purchase_unit_cost`
 *     normalizado (`Papelito Para Torta` dividido entre 60) para evitar manipulación del cliente.
 * - **Protección de Servidores (`server-db-protection.md`)**:
 *   * Cero `SELECT *`, rango máximo acotado (`MAX_DAYS = 185`), `.limit(600)`, `dynamic = 'force-dynamic'`,
 *     `maxDuration = 60`, sin consultas a tablas inexistentes.
 *
 * @dataFlow
 * - `/inventory/transfers` & `StoreTransferModal` -> `GET/POST/PATCH/DELETE /api/inventory/transfers`
 *   -> `public.inventory_store_transfers` -> `dispatchStoreTransferNotifications()` &
 *   `lib/inventory/store-transfers.ts`.
 *
 * @notes
 * - [2026-12-02] Paginación preventiva con `.range()` y orden determinista `id` en `inventory_items` y
 *   `store_order_template` (evita truncamiento silencioso de PostgREST en 1,000 filas) + añadido
 *   `cover\s*para\s*taco` a `DISPOSABLE_NAME_RX`.
 * - [2026-12-02] Catálogo `itemsCatalog` migrado de `inventory_weekly_bases` (truncado en 1,000 filas) a
 *   `store_order_template` (`daily`, `liquids`, `uniforms`) + clasificación inteligente con `isActiveMeat`
 *   (8 carnes oficiales en prioridad 1–8), `priorityRank` y grupo `uniforms` separado de cocina.
 * - [2026-11-30] Corregido bug previo donde `includeCatalog=1` consultaba la tabla inexistente
 *   `store_daily_order_bases` (ahora usa `inventory_weekly_bases` + `inventory_items` + `inventory_categories`).
 * - [2026-11-30] Agregado fallback a `public.users` para resolver `store_id` y `full_name` cuando el JWT
 *   no incluye `storeId` explícito.
 */

import crypto from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { addDaysIso, getBusinessDateLA, isValidIsoDate } from '@/lib/inventory/food-cost-sales-resolver'
import {
  computeTransferUnitCostUsd,
  generateTransferFolioCode,
  normalizeTransferReason,
  type StoreTransferReason,
} from '@/lib/inventory/store-transfers'
import { dispatchStoreTransferNotifications } from '@/lib/inventory/store-transfer-notifications'
import { ACTIVE_PROTEIN_IDS } from '@/lib/inventory/meat-allocation'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_RANGE_DAYS = 185
const MAX_LINES_PER_VOUCHER = 30
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const TRANSFER_SELECT_COLUMNS =
  'id, transfer_group_id, folio_code, transfer_date, from_store_id, to_store_id, inventory_item_id, quantity, unit_cost_usd, reason, carrier_name, status, notes, rejection_reason, created_by_user_id, created_by_name, confirmed_by_user_id, confirmed_by_name, confirmed_at, created_at, updated_at'

function isGlobalWriteRole(role: string | undefined | null): boolean {
  const r = String(role || '').toLowerCase().trim()
  return r === 'admin' || r === 'supervisor'
}

function isGlobalReadRole(role: string | undefined | null): boolean {
  const r = String(role || '').toLowerCase().trim()
  return r === 'admin' || r === 'supervisor' || r === 'accounting' || r === 'contador'
}

function daysBetweenIso(startIso: string, endIso: string): number {
  const a = new Date(`${startIso}T00:00:00Z`).getTime()
  const b = new Date(`${endIso}T00:00:00Z`).getTime()
  return Math.round((b - a) / 86_400_000) + 1
}

async function resolveActorContext(supabase: any, authUser: any): Promise<{
  userId: number | null
  role: string
  userName: string
  userStoreId: number | null
  isGlobalWrite: boolean
  isGlobalRead: boolean
}> {
  const userId = Number(authUser?.id) || null
  let role = String(authUser?.role || '').trim().toLowerCase()
  let userName = String(authUser?.name || authUser?.full_name || authUser?.email || 'Staff').trim()
  const jwtStoreRaw = authUser?.storeId ?? authUser?.store_id ?? null
  let userStoreId =
    jwtStoreRaw !== null && jwtStoreRaw !== undefined && jwtStoreRaw !== '' && Number.isFinite(Number(jwtStoreRaw))
      ? Number(jwtStoreRaw)
      : null

  if (userId && (!userStoreId || !role || userName === 'Staff' || userName === authUser?.email)) {
    const { data: uRow } = await supabase
      .from('users')
      .select('id, full_name, role, store_id')
      .eq('id', userId)
      .maybeSingle()
    if (uRow) {
      if (uRow.role) role = String(uRow.role).trim().toLowerCase()
      if (uRow.full_name) userName = String(uRow.full_name).trim()
      if (!userStoreId && uRow.store_id && Number.isFinite(Number(uRow.store_id))) {
        userStoreId = Number(uRow.store_id)
      }
    }
  }

  return {
    userId,
    role,
    userName,
    userStoreId,
    isGlobalWrite: isGlobalWriteRole(role),
    isGlobalRead: isGlobalReadRole(role),
  }
}

const ACTIVE_MEAT_PRIORITY_BY_ID: ReadonlyMap<string, number> = new Map([
  [ACTIVE_PROTEIN_IDS.asada, 1],
  [ACTIVE_PROTEIN_IDS.pollo, 2],
  [ACTIVE_PROTEIN_IDS.pastor, 3],
  [ACTIVE_PROTEIN_IDS.cabeza, 4],
  [ACTIVE_PROTEIN_IDS.lengua, 5],
  [ACTIVE_PROTEIN_IDS.carnitas, 6],
  [ACTIVE_PROTEIN_IDS.buche, 7],
  [ACTIVE_PROTEIN_IDS.chorizo, 8],
])

// SKUs históricos de 5 lb / 2.5 lb reemplazados por porciones activas (6 oz / 8 oz)
const LEGACY_MEAT_ITEM_IDS = new Set<string>([
  'e6e17223-64b6-4760-b9fd-5b4f9058b555', // Buche 013W legacy
  '7472b83d-77a7-411e-912f-33b08f9e4af5', // Carnitas 014W legacy
  'ff6c179f-1eb1-4f2a-b927-8c72e8e60a31', // Chorizo 018W legacy
])

const UNIFORM_NAME_RX = /\b(polo|camisa|chamarra|gorra|hat|shirt|jacket|uniform|uniforme|mandil|delantal|apron)\b/i
const CLEANING_NAME_RX =
  /\b(mop|wetmop|trash\s*bag|bottle\s*spray|bleach|cloro|soap|jabon|detergent|sanitizer|limpiador|escoba|glove|guante|degreaser|windex|sponge|fibra)\b/i
const DISPOSABLE_NAME_RX =
  /\b(container|cup|vaso|lid|tapa|tray|charola|mil\s*bag|bolsa\s*agua\s*uber|foil|napkin|servilleta|fork|spoon|straw|popote|c-kdp|c48499|to-?go|box|caja\s*catering|utensil|cutlery|cover\s*para\s*taco)\b/i
const BEVERAGE_NAME_RX =
  /\b(horchata|jamaica|tamarindo|pina|agua\s*gavilan|agua\s*para|champurrado|cafe\s*de\s*olla|cafe\s*regular|cafe\s*descafeinado|soda|coke|sprite|fanta|jarrito|coca|limonada|pepsi)\b/i
const CORE_KITCHEN_STAPLE_RX =
  /\b(arroz|frijol|tortilla|aguacate|crema|mayonesa|queso|salsa|rajas|lima|limon|lettuce|lechuga|cebolla|cilantro|tomate|pan\s*torta|telera|bolillo|papelito\s*para\s*torta|cheesecake|flan|milanesa|milaneza|jamon|huevo|chips|totopo|amarillo\s*cheese)\b/i

function classifyTransferCatalogItem(params: {
  itemId: string
  name: string
  categoryName: string
  inDailyOrder: boolean
  inLiquidsTemplate: boolean
  inUniformsTemplate: boolean
}): { catalogGroup: string; isActiveMeat: boolean; priorityRank: number } {
  const { itemId, name, categoryName, inDailyOrder, inLiquidsTemplate, inUniformsTemplate } = params
  const meatRank = ACTIVE_MEAT_PRIORITY_BY_ID.get(itemId)
  if (meatRank !== undefined) {
    return { catalogGroup: 'meats', isActiveMeat: true, priorityRank: meatRank }
  }

  const nameNorm = String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  const catNorm = String(categoryName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

  if (LEGACY_MEAT_ITEM_IDS.has(itemId)) {
    return { catalogGroup: 'other', isActiveMeat: false, priorityRank: 95 }
  }
  if (inUniformsTemplate || UNIFORM_NAME_RX.test(nameNorm)) {
    return { catalogGroup: 'uniforms', isActiveMeat: false, priorityRank: 100 }
  }
  if (catNorm.includes('limpieza') || CLEANING_NAME_RX.test(nameNorm)) {
    return { catalogGroup: 'cleaning', isActiveMeat: false, priorityRank: 85 }
  }
  if (catNorm.includes('bebida') || BEVERAGE_NAME_RX.test(nameNorm)) {
    return { catalogGroup: 'beverages', isActiveMeat: false, priorityRank: inDailyOrder || inLiquidsTemplate ? 32 : 65 }
  }
  if (
    (catNorm.includes('desechable') || DISPOSABLE_NAME_RX.test(nameNorm)) &&
    !nameNorm.includes('papelito para torta')
  ) {
    return { catalogGroup: 'disposables', isActiveMeat: false, priorityRank: 75 }
  }
  if (inDailyOrder) {
    const isCoreStaple = CORE_KITCHEN_STAPLE_RX.test(nameNorm)
    return { catalogGroup: 'daily', isActiveMeat: false, priorityRank: isCoreStaple ? 20 : 45 }
  }
  if (inLiquidsTemplate) {
    return { catalogGroup: 'food', isActiveMeat: false, priorityRank: 55 }
  }
  if (catNorm.includes('edible') || catNorm.includes('secos') || catNorm.includes('cooler')) {
    return { catalogGroup: 'food', isActiveMeat: false, priorityRank: 60 }
  }
  return { catalogGroup: 'other', isActiveMeat: false, priorityRank: 90 }
}

export async function GET(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const supabase = await getSupabaseAdminClient()
    const actor = await resolveActorContext(supabase, auth.user)

    const sp = request.nextUrl.searchParams
    const todayLA = getBusinessDateLA()
    const defaultStart = addDaysIso(todayLA, -30)

    const rawStoreId = (sp.get('storeId') || 'all').trim()
    const startDate = (sp.get('startDate') || defaultStart).trim()
    const endDate = (sp.get('endDate') || todayLA).trim()
    const statusFilter = (sp.get('status') || 'all').trim().toLowerCase()
    const includeCatalog = sp.get('includeCatalog') === '1'

    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || startDate > endDate) {
      return NextResponse.json({ error: 'Rango de fechas inválido.' }, { status: 400 })
    }
    if (daysBetweenIso(startDate, endDate) > MAX_RANGE_DAYS) {
      return NextResponse.json(
        { error: `El rango máximo permitido por consulta es de ${MAX_RANGE_DAYS} días.` },
        { status: 400 }
      )
    }

    if (!actor.isGlobalRead && !actor.userStoreId) {
      return NextResponse.json({ error: 'Tu usuario requiere una sucursal asignada.' }, { status: 403 })
    }

    const effectiveStoreFilter = !actor.isGlobalRead
      ? actor.userStoreId
      : rawStoreId !== 'all' && /^\d+$/.test(rawStoreId)
        ? Number(rawStoreId)
        : null

    let query = supabase
      .from('inventory_store_transfers')
      .select(
        `${TRANSFER_SELECT_COLUMNS}, from_store:stores!inventory_store_transfers_from_store_id_fkey(id, name), to_store:stores!inventory_store_transfers_to_store_id_fkey(id, name), item:inventory_items!inventory_store_transfers_inventory_item_id_fkey(id, name, sku, order_unit_description, purchase_unit_cost, quantity_per_unit)`
      )
      .gte('transfer_date', startDate)
      .lte('transfer_date', endDate)
      .order('transfer_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(600)

    if (effectiveStoreFilter) {
      query = query.or(`from_store_id.eq.${effectiveStoreFilter},to_store_id.eq.${effectiveStoreFilter}`)
    }
    if (statusFilter === 'pending' || statusFilter === 'confirmed' || statusFilter === 'rejected') {
      query = query.eq('status', statusFilter)
    }

    const { data: rawRows, error } = await query
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    // Lookup creator store IDs for pending rows so UI knows whether current user's store can confirm
    const creatorIds = Array.from(
      new Set(
        (rawRows || [])
          .filter((r: any) => r.status === 'pending' && r.created_by_user_id)
          .map((r: any) => Number(r.created_by_user_id))
          .filter((id: number) => Number.isFinite(id) && id > 0)
      )
    )
    const creatorStoreMap = new Map<number, number | null>()
    if (creatorIds.length > 0) {
      const { data: cUsers } = await supabase
        .from('users')
        .select('id, store_id')
        .in('id', creatorIds.slice(0, 150))
      for (const cu of cUsers || []) {
        creatorStoreMap.set(Number(cu.id), cu.store_id ? Number(cu.store_id) : null)
      }
    }

    const transfers = (rawRows || []).map((t: any) => {
      const fromObj = Array.isArray(t.from_store) ? t.from_store[0] : t.from_store
      const toObj = Array.isArray(t.to_store) ? t.to_store[0] : t.to_store
      const itemObj = Array.isArray(t.item) ? t.item[0] : t.item
      const quantity = Number(t.quantity) || 0
      const resolvedUnitCost =
        t.unit_cost_usd !== null && t.unit_cost_usd !== undefined && Number.isFinite(Number(t.unit_cost_usd))
          ? Number(t.unit_cost_usd)
          : computeTransferUnitCostUsd({
              itemId: String(t.inventory_item_id),
              purchaseUnitCost: itemObj?.purchase_unit_cost,
              quantityPerUnit: itemObj?.quantity_per_unit,
            })
      const totalCostUsd = Math.round(quantity * resolvedUnitCost * 100) / 100
      const createdByUserId = t.created_by_user_id !== null ? Number(t.created_by_user_id) : null
      const creatorStoreId = createdByUserId ? creatorStoreMap.get(createdByUserId) ?? null : null
      const canConfirm =
        t.status === 'pending' &&
        (actor.isGlobalWrite ||
          (actor.userStoreId !== null &&
            (actor.userStoreId === Number(t.from_store_id) || actor.userStoreId === Number(t.to_store_id)) &&
            createdByUserId !== actor.userId &&
            (creatorStoreId === null || creatorStoreId !== actor.userStoreId)))

      return {
        id: String(t.id),
        transferGroupId: String(t.transfer_group_id || t.id),
        folioCode: t.folio_code ? String(t.folio_code) : `TR-${String(t.id).slice(0, 6).toUpperCase()}`,
        transferDate: String(t.transfer_date),
        fromStoreId: Number(t.from_store_id),
        fromStoreName: String(fromObj?.name || `#${t.from_store_id}`),
        toStoreId: Number(t.to_store_id),
        toStoreName: String(toObj?.name || `#${t.to_store_id}`),
        inventoryItemId: String(t.inventory_item_id),
        itemName: String(itemObj?.name || t.inventory_item_id),
        itemSku: itemObj?.sku ? String(itemObj.sku) : null,
        itemUnitDesc: itemObj?.order_unit_description ? String(itemObj.order_unit_description) : null,
        quantity,
        unitCostUsd: resolvedUnitCost,
        totalCostUsd,
        reason: normalizeTransferReason(t.reason),
        carrierName: t.carrier_name ? String(t.carrier_name) : null,
        status: String(t.status),
        notes: t.notes ? String(t.notes) : null,
        rejectionReason: t.rejection_reason ? String(t.rejection_reason) : null,
        createdByUserId,
        createdByName: t.created_by_name ? String(t.created_by_name) : null,
        confirmedByUserId: t.confirmed_by_user_id !== null ? Number(t.confirmed_by_user_id) : null,
        confirmedByName: t.confirmed_by_name ? String(t.confirmed_by_name) : null,
        confirmedAt: t.confirmed_at ? String(t.confirmed_at) : null,
        createdAt: String(t.created_at || ''),
        canConfirm,
      }
    })

    // Build grouped vouchers view
    const voucherMap = new Map<string, any>()
    for (const tr of transfers) {
      let v = voucherMap.get(tr.transferGroupId)
      if (!v) {
        v = {
          transferGroupId: tr.transferGroupId,
          folioCode: tr.folioCode,
          transferDate: tr.transferDate,
          fromStoreId: tr.fromStoreId,
          fromStoreName: tr.fromStoreName,
          toStoreId: tr.toStoreId,
          toStoreName: tr.toStoreName,
          reason: tr.reason,
          carrierName: tr.carrierName,
          notes: tr.notes,
          rejectionReason: tr.rejectionReason,
          status: tr.status,
          statuses: new Set<string>([tr.status]),
          totalItems: 0,
          totalQuantity: 0,
          totalCostUsd: 0,
          createdByUserId: tr.createdByUserId,
          createdByName: tr.createdByName,
          confirmedByName: tr.confirmedByName,
          confirmedAt: tr.confirmedAt,
          createdAt: tr.createdAt,
          canConfirm: tr.canConfirm,
          items: [] as any[],
        }
        voucherMap.set(tr.transferGroupId, v)
      }
      v.statuses.add(tr.status)
      v.totalItems += 1
      v.totalQuantity = Math.round((v.totalQuantity + tr.quantity) * 100) / 100
      v.totalCostUsd = Math.round((v.totalCostUsd + tr.totalCostUsd) * 100) / 100
      if (tr.canConfirm) v.canConfirm = true
      if (!v.rejectionReason && tr.rejectionReason) v.rejectionReason = tr.rejectionReason
      v.items.push(tr)
    }

    const vouchers = Array.from(voucherMap.values()).map((v) => {
      const statusList = Array.from(v.statuses as Set<string>)
      const derivedStatus = statusList.length === 1 ? statusList[0] : statusList.includes('pending') ? 'pending' : 'mixed'
      const { statuses: _s, ...rest } = v
      return { ...rest, status: derivedStatus }
    })

    // Inter-store USD accounting balance (confirmed transfers ONLY)
    const pairMap = new Map<
      string,
      {
        fromStoreId: number
        fromStoreName: string
        toStoreId: number
        toStoreName: string
        voucherIds: Set<string>
        linesCount: number
        totalUsd: number
      }
    >()
    const storeLedgerMap = new Map<
      number,
      {
        storeId: number
        storeName: string
        outgoingUsd: number
        incomingUsd: number
        netUsd: number
        outgoingLines: number
        incomingLines: number
      }
    >()

    const ensureStoreLedger = (storeId: number, storeName: string) => {
      let row = storeLedgerMap.get(storeId)
      if (!row) {
        row = {
          storeId,
          storeName,
          outgoingUsd: 0,
          incomingUsd: 0,
          netUsd: 0,
          outgoingLines: 0,
          incomingLines: 0,
        }
        storeLedgerMap.set(storeId, row)
      }
      return row
    }

    let confirmedLines = 0
    let pendingLines = 0
    let rejectedLines = 0
    let confirmedValueUsd = 0
    let pendingValueUsd = 0

    for (const tr of transfers) {
      if (tr.status === 'confirmed') {
        confirmedLines += 1
        confirmedValueUsd = Math.round((confirmedValueUsd + tr.totalCostUsd) * 100) / 100
        const pairKey = `${tr.fromStoreId}->${tr.toStoreId}`
        const pair = pairMap.get(pairKey) || {
          fromStoreId: tr.fromStoreId,
          fromStoreName: tr.fromStoreName,
          toStoreId: tr.toStoreId,
          toStoreName: tr.toStoreName,
          voucherIds: new Set<string>(),
          linesCount: 0,
          totalUsd: 0,
        }
        pair.voucherIds.add(tr.transferGroupId)
        pair.linesCount += 1
        pair.totalUsd = Math.round((pair.totalUsd + tr.totalCostUsd) * 100) / 100
        pairMap.set(pairKey, pair)

        const fromLedger = ensureStoreLedger(tr.fromStoreId, tr.fromStoreName)
        fromLedger.outgoingUsd = Math.round((fromLedger.outgoingUsd + tr.totalCostUsd) * 100) / 100
        fromLedger.outgoingLines += 1
        fromLedger.netUsd = Math.round((fromLedger.incomingUsd - fromLedger.outgoingUsd) * 100) / 100

        const toLedger = ensureStoreLedger(tr.toStoreId, tr.toStoreName)
        toLedger.incomingUsd = Math.round((toLedger.incomingUsd + tr.totalCostUsd) * 100) / 100
        toLedger.incomingLines += 1
        toLedger.netUsd = Math.round((toLedger.incomingUsd - toLedger.outgoingUsd) * 100) / 100
      } else if (tr.status === 'pending') {
        pendingLines += 1
        pendingValueUsd = Math.round((pendingValueUsd + tr.totalCostUsd) * 100) / 100
      } else if (tr.status === 'rejected') {
        rejectedLines += 1
      }
    }

    const accountingBalance = {
      pairs: Array.from(pairMap.values())
        .map((p) => ({
          fromStoreId: p.fromStoreId,
          fromStoreName: p.fromStoreName,
          toStoreId: p.toStoreId,
          toStoreName: p.toStoreName,
          vouchersCount: p.voucherIds.size,
          linesCount: p.linesCount,
          totalUsd: p.totalUsd,
        }))
        .sort((a, b) => b.totalUsd - a.totalUsd),
      byStore: Array.from(storeLedgerMap.values()).sort(
        (a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd)
      ),
    }

    const summary = {
      totalVouchers: vouchers.length,
      totalLines: transfers.length,
      pendingVouchers: vouchers.filter((v) => v.status === 'pending').length,
      pendingLines,
      confirmedLines,
      rejectedLines,
      confirmedValueUsd,
      pendingValueUsd,
      activeStorePairs: accountingBalance.pairs.length,
    }

    let storesCatalog: Array<{ id: number; name: string }> = []
    let itemsCatalog: Array<{
      id: string
      name: string
      sku: string | null
      unitDesc: string | null
      unitCostUsd: number
      categoryName: string
      catalogGroup: string
      inDailyOrder: boolean
      isActiveMeat: boolean
      priorityRank: number
    }> = []

    if (includeCatalog) {
      const CATALOG_PAGE_SIZE = 500
      const CATALOG_MAX_PAGES = 10

      const fetchAllCatalogPages = async <T,>(
        buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
      ): Promise<T[]> => {
        const allRows: T[] = []
        for (let page = 0; page < CATALOG_MAX_PAGES; page++) {
          const from = page * CATALOG_PAGE_SIZE
          const to = from + CATALOG_PAGE_SIZE - 1
          const { data, error: pageErr } = await buildQuery(from, to)
          if (pageErr) {
            throw new Error(pageErr.message || 'Catalog pagination query failed')
          }
          const batch = data || []
          allRows.push(...batch)
          if (batch.length < CATALOG_PAGE_SIZE) break
        }
        return allRows
      }

      const [{ data: storesData, error: storesErr }, { data: categoriesData, error: catsErr }] =
        await Promise.all([
          supabase
            .from('stores')
            .select('id, name, external_id')
            .not('external_id', 'is', null)
            .order('id', { ascending: true }),
          supabase.from('inventory_categories').select('id, name').order('id', { ascending: true }),
        ])
      if (storesErr) return NextResponse.json({ error: storesErr.message }, { status: 500 })
      if (catsErr) return NextResponse.json({ error: catsErr.message }, { status: 500 })

      const [itemsData, templateRows] = await Promise.all([
        fetchAllCatalogPages<any>((from, to) =>
          supabase
            .from('inventory_items')
            .select('id, name, sku, order_unit_description, purchase_unit_cost, quantity_per_unit, is_bodega, category_id')
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllCatalogPages<{ id: string; order_type: string; inventory_item_id: string }>((from, to) =>
          supabase
            .from('store_order_template')
            .select('id, order_type, inventory_item_id')
            .in('order_type', ['daily', 'liquids', 'uniforms'])
            .order('id', { ascending: true })
            .range(from, to)
        ),
      ])

      storesCatalog = (storesData || []).map((s: any) => ({
        id: Number(s.id),
        name: String(s.name || `#${s.id}`),
      }))

      const catNameById = new Map<string, string>()
      for (const c of categoriesData || []) {
        catNameById.set(String(c.id), String(c.name || ''))
      }
      const dailyItemIds = new Set<string>()
      const liquidsItemIds = new Set<string>()
      const uniformsItemIds = new Set<string>()
      for (const r of templateRows) {
        const itemId = String(r.inventory_item_id || '')
        if (!itemId) continue
        if (r.order_type === 'daily') dailyItemIds.add(itemId)
        else if (r.order_type === 'liquids') liquidsItemIds.add(itemId)
        else if (r.order_type === 'uniforms') uniformsItemIds.add(itemId)
      }

      itemsCatalog = (itemsData || [])
        .filter((it: any) => {
          const idStr = String(it.id)
          return (
            !it.is_bodega ||
            dailyItemIds.has(idStr) ||
            liquidsItemIds.has(idStr) ||
            uniformsItemIds.has(idStr) ||
            ACTIVE_MEAT_PRIORITY_BY_ID.has(idStr)
          )
        })
        .map((it: any) => {
          const itemId = String(it.id)
          const inDailyOrder = dailyItemIds.has(itemId) || ACTIVE_MEAT_PRIORITY_BY_ID.has(itemId)
          const inLiquidsTemplate = liquidsItemIds.has(itemId)
          const inUniformsTemplate = uniformsItemIds.has(itemId)
          const categoryName = (it.category_id && catNameById.get(String(it.category_id))) || 'General'
          const { catalogGroup, isActiveMeat, priorityRank } = classifyTransferCatalogItem({
            itemId,
            name: String(it.name),
            categoryName,
            inDailyOrder,
            inLiquidsTemplate,
            inUniformsTemplate,
          })
          return {
            id: itemId,
            name: String(it.name),
            sku: it.sku ? String(it.sku) : null,
            unitDesc: it.order_unit_description ? String(it.order_unit_description) : null,
            unitCostUsd: computeTransferUnitCostUsd({
              itemId,
              purchaseUnitCost: it.purchase_unit_cost,
              quantityPerUnit: it.quantity_per_unit,
            }),
            categoryName,
            catalogGroup,
            inDailyOrder,
            isActiveMeat,
            priorityRank,
          }
        })
        .sort((a, b) => {
          if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank
          return a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
        })
    }

    return NextResponse.json({
      transfers,
      vouchers,
      summary,
      accountingBalance,
      userContext: {
        userId: actor.userId,
        role: actor.role,
        isGlobal: actor.isGlobalWrite,
        isGlobalRead: actor.isGlobalRead,
        userStoreId: actor.userStoreId,
        todayLA,
      },
      ...(includeCatalog ? { storesCatalog, itemsCatalog } : {}),
    })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Internal error' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const supabase = await getSupabaseAdminClient()
    const actor = await resolveActorContext(supabase, auth.user)

    // Accounting/contador is read-only for creating physical transfers
    if (actor.role === 'accounting' || actor.role === 'contador') {
      return NextResponse.json(
        { error: 'El rol de Contabilidad es de solo lectura en traslados físicos.' },
        { status: 403 }
      )
    }

    const body = await request.json()
    const fromStoreId = Number(body?.from_store_id ?? body?.fromStoreId)
    const toStoreId = Number(body?.to_store_id ?? body?.toStoreId)
    const todayLA = getBusinessDateLA()
    const transferDate = String(body?.transfer_date ?? body?.transferDate ?? todayLA).trim()
    const reason: StoreTransferReason = normalizeTransferReason(body?.reason)
    const carrierName = body?.carrier_name ?? body?.carrierName
    const cleanCarrier = carrierName ? String(carrierName).trim().slice(0, 120) : null
    const notes = body?.notes ? String(body.notes).trim().slice(0, 500) : null
    const skipNotifications = Boolean(body?.skipNotifications) && actor.role === 'admin'

    if (!Number.isFinite(fromStoreId) || fromStoreId <= 0 || !Number.isFinite(toStoreId) || toStoreId <= 0) {
      return NextResponse.json({ error: 'Debes seleccionar ambas sucursales.' }, { status: 400 })
    }
    if (fromStoreId === toStoreId) {
      return NextResponse.json({ error: 'La sucursal que entrega y la que recibe deben ser distintas.' }, { status: 400 })
    }
    const maxBackDays = actor.isGlobalWrite ? 90 : 31
    const minAllowedDate = addDaysIso(todayLA, -maxBackDays)
    if (!isValidIsoDate(transferDate) || transferDate > todayLA || transferDate < minAllowedDate) {
      return NextResponse.json(
        { error: `Fecha de traslado inválida (permitido entre ${minAllowedDate} y ${todayLA}).` },
        { status: 400 }
      )
    }

    if (!actor.isGlobalWrite) {
      if (!actor.userStoreId || (actor.userStoreId !== fromStoreId && actor.userStoreId !== toStoreId)) {
        return NextResponse.json(
          { error: 'Solo puedes registrar traslados en los que participe tu sucursal.' },
          { status: 403 }
        )
      }
    }

    // Parse multi-item array OR legacy single-item payload
    const rawItems: Array<{ inventoryItemId: string; quantity: number }> = []
    if (Array.isArray(body?.items) && body.items.length > 0) {
      if (body.items.length > MAX_LINES_PER_VOUCHER) {
        return NextResponse.json(
          { error: `Máximo ${MAX_LINES_PER_VOUCHER} productos por vale de traslado.` },
          { status: 400 }
        )
      }
      for (const entry of body.items) {
        const iid = String(entry?.inventory_item_id ?? entry?.inventoryItemId ?? '').trim()
        const qty = Number(entry?.quantity)
        if (!UUID_REGEX.test(iid)) {
          return NextResponse.json({ error: 'Uno de los insumos seleccionados es inválido.' }, { status: 400 })
        }
        if (!Number.isFinite(qty) || qty <= 0 || qty > 500) {
          return NextResponse.json(
            { error: 'Todas las cantidades deben ser mayores a 0 y menores o iguales a 500.' },
            { status: 400 }
          )
        }
        rawItems.push({ inventoryItemId: iid, quantity: Math.round(qty * 100) / 100 })
      }
    } else {
      const iid = String(body?.inventory_item_id ?? body?.inventoryItemId ?? '').trim()
      const qty = Number(body?.quantity)
      if (!UUID_REGEX.test(iid)) {
        return NextResponse.json({ error: 'Insumo inválido.' }, { status: 400 })
      }
      if (!Number.isFinite(qty) || qty <= 0 || qty > 500) {
        return NextResponse.json(
          { error: 'La cantidad debe ser mayor a 0 y menor o igual a 500.' },
          { status: 400 }
        )
      }
      rawItems.push({ inventoryItemId: iid, quantity: Math.round(qty * 100) / 100 })
    }

    // Merge duplicate item lines cleanly in case user added the same SKU twice in one voucher
    const mergedByItemId = new Map<string, number>()
    for (const ln of rawItems) {
      const prev = mergedByItemId.get(ln.inventoryItemId) || 0
      const next = Math.round((prev + ln.quantity) * 100) / 100
      if (next > 500) {
        return NextResponse.json(
          { error: 'La cantidad acumulada por producto no puede superar 500 unidades.' },
          { status: 400 }
        )
      }
      mergedByItemId.set(ln.inventoryItemId, next)
    }

    const uniqueItemIds = Array.from(mergedByItemId.keys())
    const [{ data: storeRows, error: stErr }, { data: itemRows, error: itErr }] = await Promise.all([
      supabase.from('stores').select('id, name').in('id', [fromStoreId, toStoreId]),
      supabase
        .from('inventory_items')
        .select('id, name, sku, order_unit_description, purchase_unit_cost, quantity_per_unit')
        .in('id', uniqueItemIds),
    ])
    if (stErr) return NextResponse.json({ error: stErr.message }, { status: 500 })
    if (itErr) return NextResponse.json({ error: itErr.message }, { status: 500 })

    const storeById = new Map<number, string>()
    for (const st of storeRows || []) storeById.set(Number(st.id), String(st.name || `#${st.id}`))
    if (!storeById.has(fromStoreId) || !storeById.has(toStoreId)) {
      return NextResponse.json({ error: 'Sucursal de origen o destino no encontrada.' }, { status: 400 })
    }

    const itemById = new Map<string, any>()
    for (const it of itemRows || []) itemById.set(String(it.id), it)
    for (const iid of uniqueItemIds) {
      if (!itemById.has(iid)) {
        return NextResponse.json({ error: `Producto no encontrado (${iid}).` }, { status: 400 })
      }
    }

    const transferGroupId = crypto.randomUUID()
    const folioCode = generateTransferFolioCode(transferDate)
    const initialStatus = actor.isGlobalWrite ? 'confirmed' : 'pending'
    const nowIso = new Date().toISOString()

    const insertRows = uniqueItemIds.map((iid) => {
      const itemMeta = itemById.get(iid)
      const qty = mergedByItemId.get(iid)!
      const unitCostUsd = computeTransferUnitCostUsd({
        itemId: iid,
        purchaseUnitCost: itemMeta?.purchase_unit_cost,
        quantityPerUnit: itemMeta?.quantity_per_unit,
      })
      return {
        transfer_group_id: transferGroupId,
        folio_code: folioCode,
        transfer_date: transferDate,
        from_store_id: fromStoreId,
        to_store_id: toStoreId,
        inventory_item_id: iid,
        quantity: qty,
        unit_cost_usd: unitCostUsd,
        reason,
        carrier_name: cleanCarrier,
        status: initialStatus,
        notes,
        created_by_user_id: actor.userId,
        created_by_name: actor.userName,
        confirmed_by_user_id: actor.isGlobalWrite ? actor.userId : null,
        confirmed_by_name: actor.isGlobalWrite ? actor.userName : null,
        confirmed_at: actor.isGlobalWrite ? nowIso : null,
      }
    })

    const { data: createdRows, error: insErr } = await supabase
      .from('inventory_store_transfers')
      .insert(insertRows)
      .select(TRANSFER_SELECT_COLUMNS)

    if (insErr) {
      return NextResponse.json({ error: insErr.message }, { status: 500 })
    }

    let notificationResult = null
    if (!skipNotifications) {
      notificationResult = await dispatchStoreTransferNotifications({
        event: initialStatus === 'confirmed' ? 'created_confirmed' : 'created_pending',
        transferGroupId,
        folioCode,
        transferDate,
        fromStoreId,
        fromStoreName: storeById.get(fromStoreId) || `#${fromStoreId}`,
        toStoreId,
        toStoreName: storeById.get(toStoreId) || `#${toStoreId}`,
        reason,
        carrierName: cleanCarrier,
        notes,
        actorUserId: actor.userId,
        actorName: actor.userName,
        actorStoreId: actor.userStoreId,
        lines: insertRows.map((row) => {
          const itemMeta = itemById.get(row.inventory_item_id)
          return {
            itemName: String(itemMeta?.name || row.inventory_item_id),
            itemSku: itemMeta?.sku ? String(itemMeta.sku) : null,
            unitDesc: itemMeta?.order_unit_description ? String(itemMeta.order_unit_description) : null,
            quantity: Number(row.quantity),
            unitCostUsd: Number(row.unit_cost_usd || 0),
          }
        }),
      })
    }

    return NextResponse.json(
      {
        transfer: createdRows?.[0] || null,
        transfers: createdRows || [],
        transferGroupId,
        folioCode,
        status: initialStatus,
        notifications: notificationResult,
      },
      { status: 201 }
    )
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Internal error' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const supabase = await getSupabaseAdminClient()
    const actor = await resolveActorContext(supabase, auth.user)

    if (actor.role === 'accounting' || actor.role === 'contador') {
      return NextResponse.json(
        { error: 'El rol de Contabilidad es de solo lectura.' },
        { status: 403 }
      )
    }

    const body = await request.json()
    const id = String(body?.id || '').trim()
    const transferGroupId = String(body?.transfer_group_id ?? body?.transferGroupId ?? '').trim()
    const action = String(body?.action || '').trim().toLowerCase()
    const rejectionReason = body?.rejection_reason ?? body?.rejectionReason
    const cleanRejectionReason = rejectionReason ? String(rejectionReason).trim().slice(0, 300) : null
    const skipNotifications = Boolean(body?.skipNotifications) && actor.role === 'admin'

    if ((!id && !transferGroupId) || (action !== 'confirm' && action !== 'reject')) {
      return NextResponse.json({ error: 'Acción o identificador inválido.' }, { status: 400 })
    }

    let fetchQuery = supabase
      .from('inventory_store_transfers')
      .select(
        `${TRANSFER_SELECT_COLUMNS}, from_store:stores!inventory_store_transfers_from_store_id_fkey(id, name), to_store:stores!inventory_store_transfers_to_store_id_fkey(id, name), item:inventory_items!inventory_store_transfers_inventory_item_id_fkey(id, name, sku, order_unit_description)`
      )
    fetchQuery = transferGroupId ? fetchQuery.eq('transfer_group_id', transferGroupId) : fetchQuery.eq('id', id)

    const { data: existingRows, error: fetchErr } = await fetchQuery
    if (fetchErr || !existingRows || existingRows.length === 0) {
      return NextResponse.json({ error: 'Traslado no encontrado.' }, { status: 404 })
    }

    const pendingRows = existingRows.filter((r: any) => r.status === 'pending')
    if (pendingRows.length === 0) {
      return NextResponse.json({ error: 'Este traslado ya fue procesado.' }, { status: 409 })
    }

    const firstRow = pendingRows[0]
    if (!actor.isGlobalWrite) {
      const participates =
        actor.userStoreId !== null &&
        (actor.userStoreId === Number(firstRow.from_store_id) ||
          actor.userStoreId === Number(firstRow.to_store_id))
      if (!participates) {
        return NextResponse.json({ error: 'Sin permiso sobre este traslado.' }, { status: 403 })
      }
      if (action === 'confirm') {
        if (firstRow.created_by_user_id && Number(firstRow.created_by_user_id) === actor.userId) {
          return NextResponse.json(
            { error: 'Debe confirmarlo la sucursal contraparte o un Supervisor/Admin.' },
            { status: 403 }
          )
        }
        // Also enforce different store from creator's store
        if (firstRow.created_by_user_id) {
          const { data: creatorUser } = await supabase
            .from('users')
            .select('store_id')
            .eq('id', Number(firstRow.created_by_user_id))
            .maybeSingle()
          if (creatorUser?.store_id && Number(creatorUser.store_id) === actor.userStoreId) {
            return NextResponse.json(
              { error: 'La confirmación debe realizarla la sucursal contraparte o un Supervisor/Admin.' },
              { status: 403 }
            )
          }
        }
      }
    }

    const nextStatus = action === 'confirm' ? 'confirmed' : 'rejected'
    const nowIso = new Date().toISOString()
    const targetIds = pendingRows.map((r: any) => String(r.id))

    const { data: updatedRows, error: updErr } = await supabase
      .from('inventory_store_transfers')
      .update({
        status: nextStatus,
        confirmed_by_user_id: actor.userId,
        confirmed_by_name: actor.userName,
        confirmed_at: nowIso,
        rejection_reason: nextStatus === 'rejected' ? cleanRejectionReason : null,
        updated_at: nowIso,
      })
      .in('id', targetIds)
      .select(TRANSFER_SELECT_COLUMNS)

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 500 })
    }

    let notificationResult = null
    if (!skipNotifications) {
      const fromObj = Array.isArray(firstRow.from_store) ? firstRow.from_store[0] : firstRow.from_store
      const toObj = Array.isArray(firstRow.to_store) ? firstRow.to_store[0] : firstRow.to_store
      notificationResult = await dispatchStoreTransferNotifications({
        event: nextStatus === 'confirmed' ? 'confirmed' : 'rejected',
        transferGroupId: String(firstRow.transfer_group_id || firstRow.id),
        folioCode: String(firstRow.folio_code || `TR-${String(firstRow.id).slice(0, 6).toUpperCase()}`),
        transferDate: String(firstRow.transfer_date),
        fromStoreId: Number(firstRow.from_store_id),
        fromStoreName: String(fromObj?.name || `#${firstRow.from_store_id}`),
        toStoreId: Number(firstRow.to_store_id),
        toStoreName: String(toObj?.name || `#${firstRow.to_store_id}`),
        reason: normalizeTransferReason(firstRow.reason),
        carrierName: firstRow.carrier_name ? String(firstRow.carrier_name) : null,
        notes: firstRow.notes ? String(firstRow.notes) : null,
        rejectionReason: nextStatus === 'rejected' ? cleanRejectionReason : null,
        actorUserId: actor.userId,
        actorName: actor.userName,
        actorStoreId: actor.userStoreId,
        lines: pendingRows.map((row: any) => {
          const itemObj = Array.isArray(row.item) ? row.item[0] : row.item
          return {
            itemName: String(itemObj?.name || row.inventory_item_id),
            itemSku: itemObj?.sku ? String(itemObj.sku) : null,
            unitDesc: itemObj?.order_unit_description ? String(itemObj.order_unit_description) : null,
            quantity: Number(row.quantity),
            unitCostUsd: Number(row.unit_cost_usd || 0),
          }
        }),
      })
    }

    return NextResponse.json({
      transfer: updatedRows?.[0] || null,
      transfers: updatedRows || [],
      updatedCount: updatedRows?.length || 0,
      notifications: notificationResult,
    })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Internal error' }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const id = (request.nextUrl.searchParams.get('id') || '').trim()
    const transferGroupId = (
      request.nextUrl.searchParams.get('transfer_group_id') ||
      request.nextUrl.searchParams.get('transferGroupId') ||
      ''
    ).trim()
    if (!id && !transferGroupId) {
      return NextResponse.json({ error: 'ID o transferGroupId requerido.' }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()
    const actor = await resolveActorContext(supabase, auth.user)

    let fetchQuery = supabase
      .from('inventory_store_transfers')
      .select('id, status, created_by_user_id')
    fetchQuery = transferGroupId ? fetchQuery.eq('transfer_group_id', transferGroupId) : fetchQuery.eq('id', id)

    const { data: existingRows, error: fetchErr } = await fetchQuery
    if (fetchErr || !existingRows || existingRows.length === 0) {
      return NextResponse.json({ error: 'Traslado no encontrado.' }, { status: 404 })
    }

    const allCreatorPending = existingRows.every(
      (row: any) =>
        row.status === 'pending' &&
        row.created_by_user_id &&
        Number(row.created_by_user_id) === actor.userId
    )

    if (!actor.isGlobalWrite && !allCreatorPending) {
      return NextResponse.json(
        { error: 'Solo Admin/Supervisor puede eliminar un traslado confirmado o creado por otro usuario.' },
        { status: 403 }
      )
    }

    const idsToDelete = existingRows.map((r: any) => String(r.id))
    const { error: delErr } = await supabase
      .from('inventory_store_transfers')
      .delete()
      .in('id', idsToDelete)

    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 })
    }

    return NextResponse.json({ deleted: true, deletedCount: idsToDelete.length, id: id || null, transferGroupId: transferGroupId || null })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Internal error' }, { status: 500 })
  }
}
