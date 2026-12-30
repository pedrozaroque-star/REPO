/**
 * @module components/descuentos/types
 * @description Tipos compartidos del módulo de **Auditoría de Descuentos** (`/admin/auditoria-descuentos`)
 *   de **Tacos Gavilan**, alineados al contrato canónico de `/api/discounts/audit`, `/api/sync-discounts`
 *   y la extensión aditiva `discountAudit` de `/api/toast-order-detail`.
 *
 * @businessRules
 * - Todas las cantidades monetarias están en **USD** (`number`).
 * - Las fechas de negocio siguen formato ISO `YYYY-MM-DD` en tránsito y se muestran en formato EE. UU. (`MM/DD/YYYY`).
 * - `storeId` / `allowedStores[].id` corresponde al Toast External GUID (`stores.external_id`).
 * - Los nombres visibles de sucursal nunca llevan `#` y siempre se ordenan A–Z (`lib/store-display.ts`).
 *
 * @dataFlow
 * - APIs (`/api/discounts/audit`, `/api/sync-discounts`, `/api/toast-order-detail`) → `components/descuentos/*`
 *   → `app/admin/auditoria-descuentos/page.tsx`.
 */

export type TabId =
  | 'overview'
  | 'by_reason'
  | 'by_cashier'
  | 'double'
  | 'transactions'
  | 'radar'

export type FocusValue =
  | 'all'
  | 'senior'
  | 'employee'
  | 'first_responder'
  | (string & {})

export type DatePresetId =
  | 'today'
  | 'yesterday'
  | 'last_7'
  | 'month'
  | 'last_month'

export type ExportType = 'transactions' | 'double' | 'reasons' | 'cashiers'

export type SortDir = 'asc' | 'desc'

export interface SortState {
  column: string
  direction: SortDir
}

export type DiscountScope = 'CHECK' | 'ITEM'

export type DoubleDiscountSeverity = 'HIGH' | 'MEDIUM' | 'LOW'

export type RiskLevel = 'HIGH' | 'MEDIUM' | 'WATCH'

export type VerificationStatus = 'VERIFIED_DB' | 'LEGACY_AUDIT'

export type SuppressedDiscountReason =
  | 'GHOST_DUPLICATE'
  | 'SUPERSEDED'
  | 'VOIDED'
  | 'OVER_BUDGET'

export interface AllowedStoreOption {
  id: string
  name: string
}

export interface DiscountRangeInfo {
  startDate: string
  endDate: string
  days: number
}

export interface DiscountScopeInfo {
  mode: string
  allowedStores: AllowedStoreOption[]
}

export interface DiscountKpis {
  totalAmount: number
  totalCount: number
  focusAmount: number
  focusCount: number
  otherAmount: number
  otherCount: number
  avgDiscount: number
  distinctTickets: number
  netSales: number | null
  cacheDiscountsTotal: number | null
  pctOfNetSales: number | null
  varianceVsCache: number | null
}

export interface DiscountReasonSummary {
  name: string
  count: number
  amount: number
  avgAmount: number
  pctShare: number
}

export interface DiscountStoreSummary {
  storeId: string
  storeName: string
  count: number
  amount: number
  netSales: number | null
  cacheDiscounts: number | null
  pctOfNetSales: number | null
  varianceVsCache: number | null
}

export interface DiscountCashierBreakdown {
  name: string
  count: number
  amount: number
  avgAmount: number
}

export interface DiscountCashierSummary {
  name: string
  stores: string[]
  totalCount: number
  totalAmount: number
  focusCount: number
  focusAmount: number
  topDiscount: string
  breakdowns: DiscountCashierBreakdown[]
}

export interface DiscountDailyTrendPoint {
  date: string
  amount: number
  count: number
  netSales: number | null
}

export interface AvailableReasonOption {
  name: string
  count: number
}

export interface DiscountAuditSummaryMeta {
  cacheHit: boolean
  generatedAt: string
  truncated: boolean
}

export interface DiscountAuditSummaryResponse {
  ok: true
  range: DiscountRangeInfo
  scope: DiscountScopeInfo
  kpis: DiscountKpis
  byReason: DiscountReasonSummary[]
  byStore: DiscountStoreSummary[]
  byCashier: DiscountCashierSummary[]
  dailyTrend: DiscountDailyTrendPoint[]
  availableReasons: AvailableReasonOption[]
  meta: DiscountAuditSummaryMeta
}

export interface DoubleDiscountItem {
  name: string
  amount: number
  approverName: string | null
  scope: string | null
}

export interface DoubleDiscountTicket {
  ticketKey: string
  orderId: string | null
  checkId: string | null
  checkGuid: string | null
  storeId: string
  storeName: string
  businessDate: string
  openedDate: string | null
  cashier: string
  discountTypes: string[]
  discounts: DoubleDiscountItem[]
  totalAmount: number
  checkRealDiscount: number | null
  checkGrossSubtotal: number | null
  verificationStatus: VerificationStatus
  sameAmountWarning: boolean
  severity: DoubleDiscountSeverity
}

export interface DoubleDiscountResponse {
  ok: true
  range: DiscountRangeInfo
  totalCount: number
  tickets: DoubleDiscountTicket[]
}

export interface RiskRadarBreakdownCounts {
  firstResponder: number
  employee: number
  senior: number
  compManual: number
}

export interface RiskRadarEntry {
  cashier: string
  highestStoreId: string
  highestStore: string
  stores: string[]
  totalCount: number
  totalAmount: number
  riskScore: number
  riskLevel: RiskLevel
  breakdown: RiskRadarBreakdownCounts
  breakdownAmounts: RiskRadarBreakdownCounts
}

export interface RiskRadarResponse {
  ok: true
  endDate: string
  days: number
  entries: RiskRadarEntry[]
}

export interface TransactionRow {
  id: string
  storeId: string
  storeName: string
  businessDate: string
  openedDate: string | null
  discountName: string
  discountAmount: number
  approverName: string | null
  serverName: string | null
  orderId: string | null
  checkId: string | null
  checkGuid: string | null
  discountScope: string | null
  checkRealDiscount: number | null
}

export interface TransactionsCursor {
  date: string
  id: string
}

export interface TransactionsResponse {
  ok: true
  range: DiscountRangeInfo
  items: TransactionRow[]
  nextCursor: TransactionsCursor | null
  hasMore: boolean
}

export interface AuditAppliedDiscount {
  guid: string | null
  name: string
  amount: number
  scope: DiscountScope
  itemName: string | null
  approverName: string | null
}

export interface AuditSuppressedDiscount {
  guid: string | null
  name: string
  amount: number
  scope: DiscountScope
  reason: SuppressedDiscountReason
}

export interface AuditPayment {
  type: string
  amount: number
  tipAmount: number
  refundStatus: string
  refundAmount: number
}

export interface AuditCheckDetail {
  checkGuid: string | null
  checkNumber: string | null
  grossSubtotal: number
  realDiscountTotal: number
  netSubtotal: number
  taxAmount: number
  tipAmount: number
  totalAmount: number
  refundTotal: number
  isDoubleDiscount: boolean
  severity: DoubleDiscountSeverity | null
  distinctTypes: string[]
  appliedDiscounts: AuditAppliedDiscount[]
  suppressedDiscounts: AuditSuppressedDiscount[]
  payments: AuditPayment[]
}

export interface DiscountAuditPayload {
  storeId: string
  storeName: string
  businessDate: string | null
  serverName: string | null
  checks: AuditCheckDetail[]
  totals: {
    grossSubtotal: number
    realDiscountTotal: number
    netSubtotal: number
    taxAmount: number
    tipAmount: number
    totalAmount: number
    refundTotal: number
  }
  isDoubleDiscount: boolean
}

export interface ToastOrderDetailResponse {
  order?: Record<string, any>
  discountAudit?: DiscountAuditPayload
  error?: string
}

export interface SyncStoreFailure {
  storeId: string
  storeName: string
  error: string
}

export interface SyncDiscountsResponse {
  ok?: boolean
  success?: boolean
  syncedDates?: string[]
  totalInserted?: number
  storesSynced?: number
  storesFailed?: SyncStoreFailure[]
  partial?: boolean
  error?: string
}

export interface DrillDownState {
  type: 'REASON' | 'EMPLOYEE' | 'STORE'
  title: string
  subtitle?: string
  filterKey: string
  focus?: string
  storeId?: string
  search?: string
}

export interface ReceiptModalState {
  loading: boolean
  orderId?: string | null
  checkId?: string | null
  storeId?: string | null
  storeName?: string | null
  cashierName?: string | null
  businessDate?: string | null
  order?: Record<string, any> | null
  discountAudit?: DiscountAuditPayload | null
  error?: string | null
}

export interface FeedbackBanner {
  id?: string
  tone: 'success' | 'error' | 'warning' | 'info'
  message: string
  detail?: string
}
