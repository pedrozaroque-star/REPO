'use client'

/**
 * @module app/inventory/transfers/page
 * @description Módulo Ejecutivo y Operativo de **Traslados de Mercancía entre Sucursales**
 *   (`/inventory/transfers`) de **Tacos Gavilan**.
 *
 * @businessRules
 * - 100% bilingüe (`ES` / `EN`) mediante `useLanguage()` (`food_cost.store_transfers.*`).
 * - Accesible para `admin`, `supervisor`, `accounting`/`contador` (solo lectura contable),
 *   `manager` y `asistente`.
 * - Doble candado de confirmación (`Origen ↔ Destino`):
 *   * `admin` / `supervisor` crean traslados directamente en `'confirmed'`.
 *   * `manager` / `asistente` crean traslados en `'pending'` y la sucursal contraparte recibe
 *     notificación por campana y correo corporativo para confirmar o rechazar.
 * - Cada traslado confirmado impacta de inmediato y de forma automática Orden Diaria, Sobrantes,
 *   Reporte Teórico vs. Físico y Alertas de Carnes (vía `lib/inventory/store-transfers.ts`).
 * - Incluye 3 vistas: Pendientes de Confirmar (con alertas de antigüedad >12h / >24h),
 *   Historial de Vales Multi-Producto y Balance Contable Inter-Sucursal en USD (Precio Tienda),
 *   más exportación segura a CSV Excel (UTF-8 BOM) e impresión limpia PDF (`window.print()`).
 *
 * @dataFlow
 * - `GET/POST/PATCH/DELETE /api/inventory/transfers` -> `TransfersPage` + `StoreTransferModal`.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  DollarSign,
  FileSpreadsheet,
  Package,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Trash2,
  Truck,
  X,
  XCircle,
} from 'lucide-react'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import StoreTransferModal, {
  type StoreTransferLineRow,
  type StoreTransferVoucher,
} from '@/components/inventory/StoreTransferModal'
import { useLanguage } from '@/lib/i18n'
import UsDateInput from '@/components/ui/UsDateInput'
import { formatIsoToUsDate } from '@/lib/us-date-format'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

interface StoreOption {
  id: number
  name: string
}

interface SummaryData {
  totalVouchers: number
  totalLines: number
  pendingVouchers: number
  pendingLines: number
  confirmedLines: number
  rejectedLines: number
  confirmedValueUsd: number
  pendingValueUsd: number
  activeStorePairs: number
}

interface AccountingPairRow {
  fromStoreId: number
  fromStoreName: string
  toStoreId: number
  toStoreName: string
  vouchersCount: number
  linesCount: number
  totalUsd: number
}

interface AccountingStoreLedgerRow {
  storeId: number
  storeName: string
  outgoingUsd: number
  incomingUsd: number
  netUsd: number
  outgoingLines: number
  incomingLines: number
}

interface UserTransferContext {
  userId: number | null
  role: string
  isGlobal: boolean
  isGlobalRead: boolean
  userStoreId: number | null
  todayLA: string
}

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

function getTodayIsoLA(): string {
  try {
    const now = new Date()
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    })
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]))
    const dateStr = `${parts.year}-${parts.month}-${parts.day}`
    const hour = Number(parts.hour || 12)
    if (hour < 6) {
      return shiftIsoDays(dateStr, -1)
    }
    return dateStr
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

function shiftIsoDays(iso: string, deltaDays: number): string {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + deltaDays)
  return d.toISOString().slice(0, 10)
}

function formatUsd(val: number): string {
  const n = Number.isFinite(val) ? val : 0
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatSignedUsd(val: number): string {
  const n = Number.isFinite(val) ? val : 0
  if (Math.abs(n) < 0.005) return '$0.00'
  const sign = n > 0 ? '+' : '-'
  return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function escapeCsvCell(raw: unknown): string {
  let s = String(raw ?? '')
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

function computeElapsedHours(createdAtIso: string): number {
  const ts = new Date(createdAtIso).getTime()
  if (!Number.isFinite(ts)) return 0
  return Math.max(0, Math.round(((Date.now() - ts) / 3_600_000) * 10) / 10)
}

export default function InventoryTransfersPage() {
  return (
    <ProtectedRoute
      allowedRoles={[
        'admin',
        'supervisor',
        'accounting',
        'contador',
        'manager',
        'gerente',
        'general_manager',
        'asistente',
        'assistant',
      ]}
    >
      <InventoryTransfersContent />
    </ProtectedRoute>
  )
}

function InventoryTransfersContent() {
  const { t, language } = useLanguage()

  const defaultEnd = useMemo(() => getTodayIsoLA(), [])
  const defaultStart = useMemo(() => shiftIsoDays(defaultEnd, -29), [defaultEnd])

  const [storeId, setStoreId] = useState<string>('all')
  const [startDate, setStartDate] = useState<string>(defaultStart)
  const [endDate, setEndDate] = useState<string>(defaultEnd)
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [searchTerm, setSearchTerm] = useState<string>('')
  const [activeTab, setActiveTab] = useState<'pending' | 'history' | 'balance'>('history')
  const [expandedVouchers, setExpandedVouchers] = useState<Record<string, boolean>>({})

  const [loading, setLoading] = useState<boolean>(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const [actionId, setActionId] = useState<string | null>(null)
  const [rejectTargetGroupId, setRejectTargetGroupId] = useState<string | null>(null)
  const [rejectReasonInput, setRejectReasonInput] = useState<string>('')
  const [showCreateModal, setShowCreateModal] = useState<boolean>(false)

  const [userCtx, setUserCtx] = useState<UserTransferContext | null>(null)
  const [storesCatalog, setStoresCatalog] = useState<StoreOption[]>([])
  const [transfers, setTransfers] = useState<StoreTransferLineRow[]>([])
  const [vouchers, setVouchers] = useState<StoreTransferVoucher[]>([])
  const [summary, setSummary] = useState<SummaryData>({
    totalVouchers: 0,
    totalLines: 0,
    pendingVouchers: 0,
    pendingLines: 0,
    confirmedLines: 0,
    rejectedLines: 0,
    confirmedValueUsd: 0,
    pendingValueUsd: 0,
    activeStorePairs: 0,
  })
  const [accountingBalance, setAccountingBalance] = useState<{
    pairs: AccountingPairRow[]
    byStore: AccountingStoreLedgerRow[]
  }>({ pairs: [], byStore: [] })

  // Read initial ?tab=pending or ?storeId=... safely on client mount
  useEffect(() => {
    if (typeof window === 'undefined') return
    const sp = new URLSearchParams(window.location.search)
    const tabParam = (sp.get('tab') || '').trim().toLowerCase()
    if (tabParam === 'pending' || tabParam === 'history' || tabParam === 'balance') {
      setActiveTab(tabParam)
    }
    const stParam = (sp.get('storeId') || '').trim()
    if (stParam && /^\d+$/.test(stParam)) {
      setStoreId(stParam)
    }
  }, [])

  const loadTransfers = useCallback(async () => {
    setLoading(true)
    setErrorMsg(null)
    try {
      const qs = new URLSearchParams({
        includeCatalog: '1',
        startDate,
        endDate,
        status: statusFilter,
      })
      if (storeId && storeId !== 'all') {
        qs.set('storeId', storeId)
      }
      const res = await fetch(`/api/inventory/transfers?${qs.toString()}`, {
        credentials: 'include',
        headers: buildAuthHeaders(),
      })
      const json = await res.json()
      if (!res.ok) {
        setErrorMsg(String(json?.error || `HTTP ${res.status}`))
        return
      }
      if (json.userContext) {
        setUserCtx(json.userContext)
      }
      if (Array.isArray(json.storesCatalog)) {
        const mappedStores: StoreOption[] = (json.storesCatalog as StoreOption[]).map((s) => ({
          id: s.id,
          name: formatStoreDisplayName({ id: s.id, name: s.name }) || s.name,
        }))
        const formatted = sortStoresAlphabetically(mappedStores, (s) => s.name)
        setStoresCatalog(formatted)
      }

      const normStore = (id: number, name: string) =>
        formatStoreDisplayName({ id, name }) || name

      const mappedLines: StoreTransferLineRow[] = (json.transfers || []).map((tr: StoreTransferLineRow) => ({
        ...tr,
        fromStoreName: normStore(tr.fromStoreId, tr.fromStoreName),
        toStoreName: normStore(tr.toStoreId, tr.toStoreName),
      }))
      const mappedVouchers: StoreTransferVoucher[] = (json.vouchers || []).map((v: StoreTransferVoucher) => ({
        ...v,
        fromStoreName: normStore(v.fromStoreId, v.fromStoreName),
        toStoreName: normStore(v.toStoreId, v.toStoreName),
        items: (v.items || []).map((it: StoreTransferLineRow) => ({
          ...it,
          fromStoreName: normStore(it.fromStoreId, it.fromStoreName),
          toStoreName: normStore(it.toStoreId, it.toStoreName),
        })),
      }))

      setTransfers(mappedLines)
      setVouchers(mappedVouchers)
      if (json.summary) setSummary(json.summary)
      if (json.accountingBalance) {
        setAccountingBalance({
          pairs: (json.accountingBalance.pairs || []).map((p: AccountingPairRow) => ({
            ...p,
            fromStoreName: normStore(p.fromStoreId, p.fromStoreName),
            toStoreName: normStore(p.toStoreId, p.toStoreName),
          })),
          byStore: (json.accountingBalance.byStore || []).map((s: AccountingStoreLedgerRow) => ({
            ...s,
            storeName: normStore(s.storeId, s.storeName),
          })),
        })
      }
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Error'))
    } finally {
      setLoading(false)
    }
  }, [storeId, startDate, endDate, statusFilter])

  useEffect(() => {
    loadTransfers()
  }, [loadTransfers])

  const applyDatePreset = (preset: 'today' | '7d' | '14d' | '30d' | 'month') => {
    const today = userCtx?.todayLA || getTodayIsoLA()
    if (preset === 'today') {
      setStartDate(today)
      setEndDate(today)
    } else if (preset === '7d') {
      setStartDate(shiftIsoDays(today, -6))
      setEndDate(today)
    } else if (preset === '14d') {
      setStartDate(shiftIsoDays(today, -13))
      setEndDate(today)
    } else if (preset === '30d') {
      setStartDate(shiftIsoDays(today, -29))
      setEndDate(today)
    } else if (preset === 'month') {
      setStartDate(`${today.slice(0, 7)}-01`)
      setEndDate(today)
    }
  }

  const filteredVouchers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    if (!q) return vouchers
    return vouchers.filter((v) => {
      if (v.folioCode.toLowerCase().includes(q)) return true
      if (v.fromStoreName.toLowerCase().includes(q)) return true
      if (v.toStoreName.toLowerCase().includes(q)) return true
      if (v.carrierName && v.carrierName.toLowerCase().includes(q)) return true
      if (v.notes && v.notes.toLowerCase().includes(q)) return true
      if (v.createdByName && v.createdByName.toLowerCase().includes(q)) return true
      return v.items.some(
        (it) =>
          it.itemName.toLowerCase().includes(q) ||
          (it.itemSku && it.itemSku.toLowerCase().includes(q))
      )
    })
  }, [vouchers, searchTerm])

  const pendingVouchers = useMemo(
    () => filteredVouchers.filter((v) => v.status === 'pending'),
    [filteredVouchers]
  )

  const isAccountingReadOnly =
    userCtx?.role === 'accounting' || userCtx?.role === 'contador'

  const reasonLabel = (reason: string) => {
    switch (reason) {
      case 'emergency':
        return t('food_cost.store_transfers.reason_emergency')
      case 'rebalance':
        return t('food_cost.store_transfers.reason_rebalance')
      case 'other':
        return t('food_cost.store_transfers.reason_other')
      case 'loan':
      default:
        return t('food_cost.store_transfers.reason_loan')
    }
  }

  const renderStatusBadge = (status: string) => {
    if (status === 'confirmed') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
          <CheckCircle2 className="w-3 h-3" />
          {t('food_cost.store_transfers.status_confirmed')}
        </span>
      )
    }
    if (status === 'rejected') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
          <XCircle className="w-3 h-3" />
          {t('food_cost.store_transfers.status_rejected')}
        </span>
      )
    }
    if (status === 'mixed') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
          {t('food_cost.store_transfers.status_mixed')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
        <Clock className="w-3 h-3" />
        {t('food_cost.store_transfers.status_pending')}
      </span>
    )
  }

  const handleConfirmVoucher = async (transferGroupId: string) => {
    setActionId(transferGroupId)
    setFeedback(null)
    try {
      const res = await fetch('/api/inventory/transfers', {
        method: 'PATCH',
        credentials: 'include',
        headers: buildAuthHeaders(),
        body: JSON.stringify({ transfer_group_id: transferGroupId, action: 'confirm' }),
      })
      const json = await res.json()
      if (!res.ok) {
        setFeedback({ ok: false, text: String(json?.error || `HTTP ${res.status}`) })
        return
      }
      setFeedback({ ok: true, text: t('food_cost.store_transfers.created_ok_confirmed') })
      await loadTransfers()
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setActionId(null)
    }
  }

  const handleRejectVoucherSubmit = async (transferGroupId: string) => {
    setActionId(transferGroupId)
    setFeedback(null)
    try {
      const res = await fetch('/api/inventory/transfers', {
        method: 'PATCH',
        credentials: 'include',
        headers: buildAuthHeaders(),
        body: JSON.stringify({
          transfer_group_id: transferGroupId,
          action: 'reject',
          rejection_reason: rejectReasonInput.trim() || null,
        }),
      })
      const json = await res.json()
      if (!res.ok) {
        setFeedback({ ok: false, text: String(json?.error || `HTTP ${res.status}`) })
        return
      }
      setRejectTargetGroupId(null)
      setRejectReasonInput('')
      await loadTransfers()
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setActionId(null)
    }
  }

  const handleDeleteVoucher = async (transferGroupId: string) => {
    if (typeof window !== 'undefined' && !window.confirm(t('food_cost.store_transfers.delete_confirm_prompt'))) {
      return
    }
    setActionId(transferGroupId)
    setFeedback(null)
    try {
      const res = await fetch(
        `/api/inventory/transfers?transfer_group_id=${encodeURIComponent(transferGroupId)}`,
        {
          method: 'DELETE',
          credentials: 'include',
          headers: buildAuthHeaders(),
        }
      )
      const json = await res.json()
      if (!res.ok) {
        setFeedback({ ok: false, text: String(json?.error || `HTTP ${res.status}`) })
        return
      }
      await loadTransfers()
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setActionId(null)
    }
  }

  const handleExportCsv = () => {
    const header = [
      'Folio',
      'Fecha Laboral',
      'Sucursal Entrega (Origen)',
      'Sucursal Recibe (Destino)',
      'SKU',
      'Producto',
      'Empaque',
      'Cantidad',
      'Costo Unitario USD',
      'Valor Total USD',
      'Motivo',
      'Transporto',
      'Estado',
      'Registrado Por',
      'Confirmado Por',
      'Confirmado En',
      'Notas',
      'Motivo Rechazo',
    ]

    const lines = [header.map(escapeCsvCell).join(',')]
    for (const tr of transfers) {
      lines.push(
        [
          tr.folioCode,
          formatIsoToUsDate(tr.transferDate),
          tr.fromStoreName,
          tr.toStoreName,
          tr.itemSku || '',
          tr.itemName,
          tr.itemUnitDesc || '',
          tr.quantity,
          tr.unitCostUsd.toFixed(4),
          tr.totalCostUsd.toFixed(2),
          reasonLabel(tr.reason),
          tr.carrierName || '',
          tr.status,
          tr.createdByName || '',
          tr.confirmedByName || '',
          tr.confirmedAt || '',
          tr.notes || '',
          tr.rejectionReason || '',
        ]
          .map(escapeCsvCell)
          .join(',')
      )
    }

    const csv = `\uFEFF${lines.join('\r\n')}`
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `tacos_gavilan_traslados_${startDate}_a_${endDate}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const toggleExpand = (groupId: string) => {
    setExpandedVouchers((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
  }

  const activePreset = useMemo(() => {
    const today = userCtx?.todayLA || defaultEnd
    if (startDate === today && endDate === today) return 'today'
    if (endDate === today && startDate === shiftIsoDays(today, -6)) return '7d'
    if (endDate === today && startDate === shiftIsoDays(today, -13)) return '14d'
    if (endDate === today && startDate === shiftIsoDays(today, -29)) return '30d'
    if (endDate === today && startDate === `${today.slice(0, 7)}-01`) return 'month'
    return null
  }, [startDate, endDate, userCtx?.todayLA, defaultEnd])

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-6 py-6 print:px-0 print:py-0 space-y-5">
      {/* Header Principal — Estilo nativo limpio SM TEG (igual a Orden Diaria / Viele & Sons) */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
        <div className="flex items-start gap-3.5">
          <span className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shadow-2xs shrink-0 mt-0.5 print:hidden">
            <ArrowRightLeft className="w-5 h-5" />
          </span>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              {t('food_cost.store_transfers.page_title')}
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5 max-w-3xl">
              {t('food_cost.store_transfers.page_subtitle')}
            </p>
            {isAccountingReadOnly && (
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-1">
                {t('food_cost.store_transfers.accounting_readonly_notice')}
              </p>
            )}
            <p className="hidden print:block text-[11px] text-slate-500 mt-1.5">
              {t('food_cost.store_transfers.print_generated_at')}: {formatIsoToUsDate(startDate)} → {formatIsoToUsDate(endDate)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0 print:hidden">
          {!isAccountingReadOnly && (
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold shadow-sm transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>{t('food_cost.store_transfers.new_transfer_btn')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={transfers.length === 0 || loading}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>{t('food_cost.store_transfers.export_csv_btn')}</span>
          </button>

          <button
            type="button"
            onClick={() => window.print()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
          >
            <Printer className="w-4 h-4 text-slate-500 dark:text-slate-400" />
            <span>{t('food_cost.store_transfers.print_pdf_btn')}</span>
          </button>
        </div>
      </div>

      {/* Barra de Filtros Clara y Legible */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3.5 print:hidden">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
          {userCtx?.isGlobalRead && (
            <div className="lg:col-span-3">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
                {t('tvf.store_label')}
              </label>
              <div className="relative">
                <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <select
                  value={storeId}
                  onChange={(e) => setStoreId(e.target.value)}
                  className="w-full pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                >
                  <option value="all">{t('food_cost.store_transfers.filter_store_all')}</option>
                  {storesCatalog.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          <div className={userCtx?.isGlobalRead ? 'lg:col-span-2' : 'lg:col-span-3'}>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
              {t('food_cost.store_transfers.filter_start')}
            </label>
            <UsDateInput
              value={startDate}
              maxDate={endDate}
              onChange={setStartDate}
              ariaLabel={t('food_cost.store_transfers.filter_start')}
              inputClassName="w-full pl-3 pr-9 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
            />
          </div>

          <div className={userCtx?.isGlobalRead ? 'lg:col-span-2' : 'lg:col-span-3'}>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
              {t('food_cost.store_transfers.filter_end')}
            </label>
            <UsDateInput
              value={endDate}
              minDate={startDate}
              maxDate={userCtx?.todayLA || undefined}
              onChange={setEndDate}
              popoverAlign="right"
              ariaLabel={t('food_cost.store_transfers.filter_end')}
              inputClassName="w-full pl-3 pr-9 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
            />
          </div>

          <div className={userCtx?.isGlobalRead ? 'lg:col-span-3' : 'lg:col-span-4'}>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
              {t('food_cost.store_transfers.col_status')}
            </label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
            >
              <option value="all">{t('food_cost.store_transfers.filter_status_all')}</option>
              <option value="pending">{t('food_cost.store_transfers.status_pending')}</option>
              <option value="confirmed">{t('food_cost.store_transfers.status_confirmed')}</option>
              <option value="rejected">{t('food_cost.store_transfers.status_rejected')}</option>
            </select>
          </div>

          <div className="lg:col-span-2 flex justify-end">
            <button
              type="button"
              onClick={loadTransfers}
              disabled={loading}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-sm font-semibold border border-slate-300 dark:border-slate-700 cursor-pointer transition-colors"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('food_cost.store_transfers.refresh_btn')}</span>
            </button>
          </div>
        </div>

        {/* Atajos de Fecha + Buscador */}
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['today', t('food_cost.store_transfers.filter_preset_today')],
                ['7d', t('food_cost.store_transfers.filter_preset_7d')],
                ['14d', t('food_cost.store_transfers.filter_preset_14d')],
                ['30d', t('food_cost.store_transfers.filter_preset_30d')],
                ['month', t('food_cost.store_transfers.filter_preset_month')],
              ] as const
            ).map(([presetKey, label]) => {
              const isSelected = activePreset === presetKey
              return (
                <button
                  key={presetKey}
                  type="button"
                  onClick={() => applyDatePreset(presetKey)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                      : 'bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>

          <div className="relative w-full md:w-80">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={t('food_cost.store_transfers.search_placeholder')}
              className="w-full pl-9 pr-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500"
            />
          </div>
        </div>
      </div>

      {/* Feedback / Error Banners */}
      {errorMsg && (
        <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 px-4 py-3 text-xs font-bold text-rose-800 dark:text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {feedback && (
        <div
          className={`rounded-xl px-4 py-3 text-xs font-bold border flex items-center justify-between gap-2 ${
            feedback.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <section className="grid grid-cols-2 xl:grid-cols-4 gap-3.5">
        <div className="bg-white dark:bg-slate-900 rounded-xl p-4 border border-slate-200 dark:border-slate-800 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              {t('food_cost.store_transfers.kpi_vouchers')}
            </span>
            <Package className="w-4 h-4 text-slate-400" />
          </div>
          <div className="mt-1.5 text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
            {summary.totalVouchers}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {summary.totalLines} {t('food_cost.store_transfers.col_lines_count').toLowerCase()}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setActiveTab('pending')}
          className={`text-left rounded-xl p-4 border shadow-2xs transition-colors cursor-pointer ${
            summary.pendingVouchers > 0
              ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-300 dark:border-amber-700'
              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300'
          }`}
        >
          <div className="flex items-center justify-between">
            <span
              className={`text-xs font-semibold ${
                summary.pendingVouchers > 0
                  ? 'text-amber-800 dark:text-amber-300'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {t('food_cost.store_transfers.kpi_pending')}
            </span>
            <Clock
              className={`w-4 h-4 ${
                summary.pendingVouchers > 0 ? 'text-amber-600' : 'text-slate-400'
              }`}
            />
          </div>
          <div
            className={`mt-1.5 text-2xl font-bold tabular-nums ${
              summary.pendingVouchers > 0
                ? 'text-amber-900 dark:text-amber-200'
                : 'text-slate-900 dark:text-white'
            }`}
          >
            {summary.pendingVouchers}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {formatUsd(summary.pendingValueUsd)} USD
          </div>
        </button>

        <div className="bg-white dark:bg-slate-900 rounded-xl p-4 border border-slate-200 dark:border-slate-800 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              {t('food_cost.store_transfers.kpi_confirmed_usd')}
            </span>
            <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="mt-1.5 text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
            {formatUsd(summary.confirmedValueUsd)}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {summary.confirmedLines} {t('food_cost.store_transfers.status_confirmed').toLowerCase()}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setActiveTab('balance')}
          className="text-left bg-white dark:bg-slate-900 rounded-xl p-4 border border-slate-200 dark:border-slate-800 shadow-2xs hover:border-slate-300 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              {t('food_cost.store_transfers.kpi_active_pairs')}
            </span>
            <ArrowRightLeft className="w-4 h-4 text-slate-400" />
          </div>
          <div className="mt-1.5 text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
            {summary.activeStorePairs}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {accountingBalance.byStore.length} {language === 'en' ? 'stores involved' : 'sucursales con movimiento'}
          </div>
        </button>
      </section>

      {/* Tabs Limpias */}
      <div className="border-b border-slate-200 dark:border-slate-800 flex items-center gap-1 overflow-x-auto print:hidden">
        <button
          type="button"
          onClick={() => setActiveTab('pending')}
          className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'pending'
              ? 'border-red-600 text-red-700 dark:text-red-400'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <Clock className="w-4 h-4" />
          <span>{t('food_cost.store_transfers.tab_pending')}</span>
          {summary.pendingVouchers > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-amber-500 text-white text-[11px] font-bold">
              {summary.pendingVouchers}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'history'
              ? 'border-red-600 text-red-700 dark:text-red-400'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <ArrowRightLeft className="w-4 h-4" />
          <span>{t('food_cost.store_transfers.tab_history')}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('balance')}
          className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'balance'
              ? 'border-red-600 text-red-700 dark:text-red-400'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <DollarSign className="w-4 h-4" />
          <span>{t('food_cost.store_transfers.tab_balance')}</span>
        </button>
      </div>

      {/* Main Content */}
      {loading && vouchers.length === 0 ? (
        <div className="py-12 flex justify-center">
          <SurpriseLoader />
        </div>
      ) : (
        <>
          {/* TAB 1: PENDING CONFIRMATION */}
          {activeTab === 'pending' && (
            <section className="space-y-4">
              {pendingVouchers.length === 0 ? (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-10 text-center">
                  <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2" />
                  <h3 className="text-sm font-black text-slate-900 dark:text-white">
                    {t('food_cost.store_transfers.pending_empty_title')}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    {t('food_cost.store_transfers.pending_empty_desc')}
                  </p>
                </div>
              ) : (
                pendingVouchers.map((v) => {
                  const elapsedHours = computeElapsedHours(v.createdAt)
                  const isCriticalAging = elapsedHours >= 24
                  const isWarnAging = elapsedHours >= 12 && elapsedHours < 24
                  const canDelete =
                    Boolean(userCtx?.isGlobal) ||
                    (userCtx?.userId !== null && v.createdByUserId === userCtx?.userId)

                  return (
                    <div
                      key={v.transferGroupId}
                      className={`bg-white dark:bg-slate-900 rounded-2xl border p-5 shadow-sm space-y-4 ${
                        isCriticalAging
                          ? 'border-rose-400 dark:border-rose-700'
                          : 'border-amber-300 dark:border-amber-700'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-black px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200">
                              {v.folioCode}
                            </span>
                            {renderStatusBadge(v.status)}
                            <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300">
                              {reasonLabel(v.reason)}
                            </span>
                            {isCriticalAging ? (
                              <span className="px-2 py-0.5 rounded-md text-[11px] font-black bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300">
                                🚨 {t('food_cost.store_transfers.aging_critical_24h')} ({elapsedHours}
                                {t('food_cost.store_transfers.hours_ago')})
                              </span>
                            ) : isWarnAging ? (
                              <span className="px-2 py-0.5 rounded-md text-[11px] font-black bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                ⏰ {t('food_cost.store_transfers.aging_warning_12h')} ({elapsedHours}
                                {t('food_cost.store_transfers.hours_ago')})
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-500">
                                {elapsedHours} {t('food_cost.store_transfers.hours_ago')}
                              </span>
                            )}
                          </div>

                          <div className="text-base font-black text-slate-900 dark:text-white flex flex-wrap items-center gap-2 pt-1">
                            <span className="text-rose-700 dark:text-rose-400">{v.fromStoreName}</span>
                            <ArrowRight className="w-4 h-4 text-slate-400" />
                            <span className="text-emerald-700 dark:text-emerald-400">{v.toStoreName}</span>
                          </div>

                          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                            <span>📅 {formatIsoToUsDate(v.transferDate)}</span>
                            {v.carrierName && (
                              <span className="inline-flex items-center gap-1">
                                <Truck className="w-3.5 h-3.5" />
                                {v.carrierName}
                              </span>
                            )}
                            <span>👤 {v.createdByName || '—'}</span>
                          </div>
                        </div>

                        <div className="text-right">
                          <div className="text-[11px] font-bold uppercase text-slate-400">
                            {t('food_cost.store_transfers.col_value_usd')}
                          </div>
                          <div className="text-xl font-black text-slate-900 dark:text-white">
                            {formatUsd(v.totalCostUsd)}
                          </div>
                        </div>
                      </div>

                      {v.notes && (
                        <div className="text-xs bg-slate-50 dark:bg-slate-800/60 rounded-xl px-3.5 py-2 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                          <strong>{t('food_cost.store_transfers.notes_label')}:</strong> {v.notes}
                        </div>
                      )}

                      {/* Items Table */}
                      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-bold">
                            <tr>
                              <th className="px-3 py-2">{t('food_cost.store_transfers.col_item')}</th>
                              <th className="px-3 py-2 text-right">{t('food_cost.store_transfers.col_qty')}</th>
                              <th className="px-3 py-2 text-right">{t('food_cost.store_transfers.unit_cost_label')}</th>
                              <th className="px-3 py-2 text-right">{t('food_cost.store_transfers.line_total_label')}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                            {v.items.map((ln) => (
                              <tr key={ln.id}>
                                <td className="px-3 py-2 font-semibold text-slate-800 dark:text-slate-200">
                                  {ln.itemName}{' '}
                                  <span className="text-[11px] font-normal text-slate-400">
                                    {[ln.itemSku, ln.itemUnitDesc].filter(Boolean).join(' · ')}
                                  </span>
                                </td>
                                <td className="px-3 py-2 text-right font-black text-indigo-700 dark:text-indigo-300">
                                  {ln.quantity}
                                </td>
                                <td className="px-3 py-2 text-right text-slate-500">
                                  {formatUsd(ln.unitCostUsd)}
                                </td>
                                <td className="px-3 py-2 text-right font-black text-slate-900 dark:text-white">
                                  {formatUsd(ln.totalCostUsd)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {/* Actions */}
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1 print:hidden">
                        <div>
                          {!v.canConfirm && !isAccountingReadOnly && (
                            <span className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                              ⏳ {t('food_cost.store_transfers.waiting_counterparty')}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {v.canConfirm && !isAccountingReadOnly && (
                            <button
                              type="button"
                              disabled={actionId === v.transferGroupId}
                              onClick={() => handleConfirmVoucher(v.transferGroupId)}
                              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-sm disabled:opacity-50 cursor-pointer"
                            >
                              <Check className="w-4 h-4" />
                              <span>{t('food_cost.store_transfers.confirm_voucher_btn')}</span>
                            </button>
                          )}

                          {!isAccountingReadOnly && (
                            <button
                              type="button"
                              disabled={actionId === v.transferGroupId}
                              onClick={() => {
                                setRejectTargetGroupId(v.transferGroupId)
                                setRejectReasonInput('')
                              }}
                              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black disabled:opacity-50 cursor-pointer"
                            >
                              <X className="w-4 h-4" />
                              <span>{t('food_cost.store_transfers.reject_voucher_btn')}</span>
                            </button>
                          )}

                          {canDelete && (
                            <button
                              type="button"
                              disabled={actionId === v.transferGroupId}
                              onClick={() => handleDeleteVoucher(v.transferGroupId)}
                              className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-bold cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>{t('food_cost.store_transfers.delete_voucher_btn')}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Inline Reject Reason Form */}
                      {rejectTargetGroupId === v.transferGroupId && (
                        <div className="rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 p-3.5 space-y-2.5">
                          <label className="block text-xs font-bold text-rose-900 dark:text-rose-200">
                            {t('food_cost.store_transfers.reject_reason_prompt')}
                          </label>
                          <div className="flex flex-col sm:flex-row gap-2">
                            <input
                              type="text"
                              value={rejectReasonInput}
                              onChange={(e) => setRejectReasonInput(e.target.value)}
                              placeholder={t('food_cost.store_transfers.reject_reason_placeholder')}
                              className="flex-1 rounded-xl border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white"
                            />
                            <button
                              type="button"
                              disabled={actionId === v.transferGroupId}
                              onClick={() => handleRejectVoucherSubmit(v.transferGroupId)}
                              className="px-4 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 text-white text-xs font-black cursor-pointer"
                            >
                              {t('food_cost.store_transfers.confirm_reject_btn')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setRejectTargetGroupId(null)}
                              className="px-3 py-2 rounded-xl bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-xs font-bold cursor-pointer"
                            >
                              {t('food_cost.store_transfers.cancel_btn')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </section>
          )}

          {/* TAB 2: HISTORY */}
          {activeTab === 'history' && (
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
              {filteredVouchers.length === 0 ? (
                <div className="p-12 text-center text-xs text-slate-500 dark:text-slate-400">
                  {t('food_cost.store_transfers.empty_history')}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold uppercase text-[11px]">
                      <tr>
                        <th className="px-3 py-3 w-8 print:hidden" />
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_folio')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_date')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_flow')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_item')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_reason')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_carrier')}</th>
                        <th className="px-3 py-3 text-right">{t('food_cost.store_transfers.col_value_usd')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_status')}</th>
                        <th className="px-3 py-3">{t('food_cost.store_transfers.col_by')}</th>
                        <th className="px-3 py-3 text-right print:hidden">{t('food_cost.store_transfers.col_actions')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {filteredVouchers.map((v) => {
                        const isExpanded = Boolean(expandedVouchers[v.transferGroupId])
                        const canDelete =
                          Boolean(userCtx?.isGlobal) ||
                          (v.status === 'pending' &&
                            userCtx?.userId !== null &&
                            v.createdByUserId === userCtx?.userId)

                        return (
                          <React.Fragment key={v.transferGroupId}>
                            <tr className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                              <td className="px-3 py-2.5 print:hidden">
                                <button
                                  type="button"
                                  onClick={() => toggleExpand(v.transferGroupId)}
                                  className="p-1 rounded hover:bg-slate-200/70 dark:hover:bg-slate-700 cursor-pointer"
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                                  )}
                                </button>
                              </td>
                              <td className="px-3 py-2.5 font-mono text-[11px] font-black text-slate-800 dark:text-slate-200 whitespace-nowrap">
                                {v.folioCode}
                              </td>
                              <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                {formatIsoToUsDate(v.transferDate)}
                              </td>
                              <td className="px-3 py-2.5 font-bold whitespace-nowrap">
                                <span className="text-rose-700 dark:text-rose-400">{v.fromStoreName}</span>
                                <span className="mx-1.5 text-slate-400">→</span>
                                <span className="text-emerald-700 dark:text-emerald-400">{v.toStoreName}</span>
                              </td>
                              <td className="px-3 py-2.5 text-slate-800 dark:text-slate-200 max-w-xs">
                                <div className="font-semibold truncate">
                                  {v.items.length === 1
                                    ? `${v.items[0].quantity}× ${v.items[0].itemName}`
                                    : `${v.items.length} productos: ${v.items.map((it) => `${it.quantity}× ${it.itemName}`).join(', ')}`}
                                </div>
                                {v.notes && (
                                  <div className="text-[11px] text-slate-400 truncate">{v.notes}</div>
                                )}
                                {v.rejectionReason && (
                                  <div className="text-[11px] text-rose-500 font-semibold">
                                    ✕ {v.rejectionReason}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                {reasonLabel(v.reason)}
                              </td>
                              <td className="px-3 py-2.5 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                {v.carrierName || '—'}
                              </td>
                              <td className="px-3 py-2.5 text-right font-black text-slate-900 dark:text-white whitespace-nowrap">
                                {formatUsd(v.totalCostUsd)}
                              </td>
                              <td className="px-3 py-2.5 whitespace-nowrap">
                                {renderStatusBadge(v.status)}
                              </td>
                              <td className="px-3 py-2.5 text-[11px] text-slate-500 whitespace-nowrap">
                                <div>{v.createdByName || '—'}</div>
                                {v.confirmedByName && v.status === 'confirmed' && (
                                  <div className="text-emerald-600 dark:text-emerald-400 font-bold">
                                    ✓ {v.confirmedByName}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-right whitespace-nowrap print:hidden">
                                <div className="inline-flex items-center gap-1">
                                  {v.status === 'pending' && v.canConfirm && !isAccountingReadOnly && (
                                    <button
                                      type="button"
                                      disabled={actionId === v.transferGroupId}
                                      onClick={() => handleConfirmVoucher(v.transferGroupId)}
                                      title={t('food_cost.store_transfers.confirm_btn')}
                                      className="p-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                                    >
                                      <Check className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {canDelete && (
                                    <button
                                      type="button"
                                      disabled={actionId === v.transferGroupId}
                                      onClick={() => handleDeleteVoucher(v.transferGroupId)}
                                      title={t('food_cost.store_transfers.delete_voucher_btn')}
                                      className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>

                            {isExpanded && (
                              <tr className="bg-slate-50/90 dark:bg-slate-800/30">
                                <td colSpan={11} className="px-6 py-3">
                                  <table className="w-full text-xs">
                                    <thead>
                                      <tr className="text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-700">
                                        <th className="py-1.5 text-left">{t('food_cost.store_transfers.col_item')}</th>
                                        <th className="py-1.5 text-right">{t('food_cost.store_transfers.col_qty')}</th>
                                        <th className="py-1.5 text-right">{t('food_cost.store_transfers.unit_cost_label')}</th>
                                        <th className="py-1.5 text-right">{t('food_cost.store_transfers.line_total_label')}</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-200/70 dark:divide-slate-700/50">
                                      {v.items.map((ln) => (
                                        <tr key={ln.id}>
                                          <td className="py-1.5 font-semibold text-slate-800 dark:text-slate-200">
                                            {ln.itemName}{' '}
                                            <span className="text-[11px] font-normal text-slate-400">
                                              {[ln.itemSku, ln.itemUnitDesc].filter(Boolean).join(' · ')}
                                            </span>
                                          </td>
                                          <td className="py-1.5 text-right font-black text-indigo-700 dark:text-indigo-300">
                                            {ln.quantity}
                                          </td>
                                          <td className="py-1.5 text-right text-slate-500">
                                            {formatUsd(ln.unitCostUsd)}
                                          </td>
                                          <td className="py-1.5 text-right font-black text-slate-900 dark:text-white">
                                            {formatUsd(ln.totalCostUsd)}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {/* TAB 3: ACCOUNTING BALANCE (USD) */}
          {activeTab === 'balance' && (
            <section className="grid grid-cols-1 xl:grid-cols-2 gap-5">
              {/* Net Position by Store */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
                  <h2 className="text-sm font-black text-slate-900 dark:text-white">
                    {t('food_cost.store_transfers.balance_store_title')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {t('food_cost.store_transfers.balance_store_subtitle')}
                  </p>
                </div>
                {accountingBalance.byStore.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    {t('food_cost.store_transfers.empty_history')}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold text-[11px] uppercase">
                        <tr>
                          <th className="px-4 py-2.5">{t('food_cost.store_transfers.col_store')}</th>
                          <th className="px-4 py-2.5 text-right">{t('food_cost.store_transfers.col_outgoing_usd')}</th>
                          <th className="px-4 py-2.5 text-right">{t('food_cost.store_transfers.col_incoming_usd')}</th>
                          <th className="px-4 py-2.5 text-right">{t('food_cost.store_transfers.col_net_usd')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {accountingBalance.byStore.map((row) => (
                          <tr key={row.storeId}>
                            <td className="px-4 py-2.5 font-bold text-slate-900 dark:text-white">
                              {row.storeName}
                            </td>
                            <td className="px-4 py-2.5 text-right font-semibold text-rose-700 dark:text-rose-400">
                              {formatUsd(row.outgoingUsd)}
                            </td>
                            <td className="px-4 py-2.5 text-right font-semibold text-emerald-700 dark:text-emerald-400">
                              {formatUsd(row.incomingUsd)}
                            </td>
                            <td className="px-4 py-2.5 text-right">
                              <div
                                className={`font-black ${
                                  row.netUsd < -0.005
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : row.netUsd > 0.005
                                      ? 'text-amber-700 dark:text-amber-300'
                                      : 'text-slate-500'
                                }`}
                              >
                                {formatSignedUsd(row.netUsd)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                {row.netUsd < -0.005
                                  ? t('food_cost.store_transfers.net_credit_badge')
                                  : row.netUsd > 0.005
                                    ? t('food_cost.store_transfers.net_debt_badge')
                                    : t('food_cost.store_transfers.net_even_badge')}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Confirmed Transfers by Store Pair */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
                  <h2 className="text-sm font-black text-slate-900 dark:text-white">
                    {t('food_cost.store_transfers.balance_pairs_title')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {t('food_cost.store_transfers.balance_pairs_subtitle')}
                  </p>
                </div>
                {accountingBalance.pairs.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    {t('food_cost.store_transfers.empty_history')}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold text-[11px] uppercase">
                        <tr>
                          <th className="px-4 py-2.5">{t('food_cost.store_transfers.col_flow')}</th>
                          <th className="px-4 py-2.5 text-right">{t('food_cost.store_transfers.col_vouchers_count')}</th>
                          <th className="px-4 py-2.5 text-right">{t('food_cost.store_transfers.col_lines_count')}</th>
                          <th className="px-4 py-2.5 text-right">{t('food_cost.store_transfers.col_value_usd')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {accountingBalance.pairs.map((p) => (
                          <tr key={`${p.fromStoreId}-${p.toStoreId}`}>
                            <td className="px-4 py-2.5 font-bold">
                              <span className="text-rose-700 dark:text-rose-400">{p.fromStoreName}</span>
                              <span className="mx-1.5 text-slate-400">→</span>
                              <span className="text-emerald-700 dark:text-emerald-400">{p.toStoreName}</span>
                            </td>
                            <td className="px-4 py-2.5 text-right text-slate-600 dark:text-slate-300 font-bold">
                              {p.vouchersCount}
                            </td>
                            <td className="px-4 py-2.5 text-right text-slate-600 dark:text-slate-300">
                              {p.linesCount}
                            </td>
                            <td className="px-4 py-2.5 text-right font-black text-slate-900 dark:text-white">
                              {formatUsd(p.totalUsd)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          )}
        </>
      )}

      {/* Multi-Item Create Modal */}
      <StoreTransferModal
        isOpen={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        defaultStoreId={storeId !== 'all' ? Number(storeId) : userCtx?.userStoreId || null}
        onTransfersUpdated={loadTransfers}
        showOpenFullModuleLink={false}
        createOnly={true}
      />
    </div>
  )
}
