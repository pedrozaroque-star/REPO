'use client'

/**
 * @module components/inventory/StoreTransferModal
 * @description Modal bilingüe (`es`/`en`) de acceso rápido para registrar vales multi-producto
 *              de **Traslados de Mercancía entre Sucursales**, confirmar/rechazar pendientes y
 *              consultar el historial reciente desde Orden Diaria, Teórico vs. Físico o el
 *              módulo dedicado `/inventory/transfers` de Tacos Gavilan.
 *
 * @businessRules
 * - Todo texto visible usa `useLanguage()` (`food_cost.store_transfers.*`) sin strings hardcodeados.
 * - Soporta múltiples productos en un mismo viaje/vale (`items[]` -> `transfer_group_id` + `folio_code`),
 *   capturando motivo (`emergency | loan | rebalance | other`), responsable que traslada (`carrier_name`)
 *   y notas, con cálculo en vivo del valor en USD (Precio Tienda).
 * - Si el usuario es `admin` o `supervisor`, el traslado se confirma de inmediato (`'confirmed'`).
 * - Si el usuario es `manager` o `asistente`, nace en `'pending'` y notifica por campana y correo
 *   a la sucursal contraparte (`CC` Supervisor) para confirmar recibo con doble candado.
 * - Invoca `onTransfersUpdated()` tras cada mutación para recalcular al instante Orden Diaria o TVF.
 *
 * @dataFlow
 * - `GET/POST/PATCH/DELETE /api/inventory/transfers` -> `StoreTransferModal` -> `onTransfersUpdated`.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  ArrowLeftRight,
  ArrowRightLeft,
  Check,
  ExternalLink,
  Plus,
  RefreshCw,
  Trash2,
  Truck,
  X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

export interface StoreTransferLineRow {
  id: string
  transferGroupId: string
  folioCode: string
  transferDate: string
  fromStoreId: number
  fromStoreName: string
  toStoreId: number
  toStoreName: string
  inventoryItemId: string
  itemName: string
  itemSku: string | null
  itemUnitDesc: string | null
  quantity: number
  unitCostUsd: number
  totalCostUsd: number
  reason: 'emergency' | 'loan' | 'rebalance' | 'other'
  carrierName: string | null
  status: 'pending' | 'confirmed' | 'rejected' | string
  notes: string | null
  rejectionReason: string | null
  createdByUserId: number | null
  createdByName: string | null
  confirmedByUserId: number | null
  confirmedByName: string | null
  confirmedAt: string | null
  createdAt: string
  canConfirm?: boolean
}

export interface StoreTransferVoucher {
  transferGroupId: string
  folioCode: string
  transferDate: string
  fromStoreId: number
  fromStoreName: string
  toStoreId: number
  toStoreName: string
  reason: 'emergency' | 'loan' | 'rebalance' | 'other'
  carrierName: string | null
  notes: string | null
  rejectionReason: string | null
  status: string
  totalItems: number
  totalQuantity: number
  totalCostUsd: number
  createdByUserId: number | null
  createdByName: string | null
  confirmedByName: string | null
  confirmedAt: string | null
  createdAt: string
  canConfirm?: boolean
  items: StoreTransferLineRow[]
}

interface StoreOption {
  id: number
  name: string
}

interface ItemOption {
  id: string
  name: string
  sku: string | null
  unitDesc: string | null
  unitCostUsd: number
  categoryName: string
  catalogGroup: string
  inDailyOrder: boolean
}

interface DraftLine {
  key: string
  inventoryItemId: string
  quantity: string
}

interface UserTransferContext {
  userId: number | null
  role: string
  isGlobal: boolean
  isGlobalRead?: boolean
  userStoreId: number | null
  todayLA: string
}

export interface StoreTransferModalProps {
  isOpen: boolean
  onClose: () => void
  defaultStoreId?: number | null
  defaultIngredientId?: string | null
  onTransfersUpdated?: () => void
  showOpenFullModuleLink?: boolean
  createOnly?: boolean
}

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

function formatUsd(val: number): string {
  const n = Number.isFinite(val) ? val : 0
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export default function StoreTransferModal({
  isOpen,
  onClose,
  defaultStoreId = null,
  defaultIngredientId = null,
  onTransfersUpdated,
  showOpenFullModuleLink = true,
  createOnly = false,
}: StoreTransferModalProps) {
  const { t } = useLanguage()

  const [loading, setLoading] = useState<boolean>(false)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [actionId, setActionId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  const [vouchers, setVouchers] = useState<StoreTransferVoucher[]>([])
  const [storesCatalog, setStoresCatalog] = useState<StoreOption[]>([])
  const [itemsCatalog, setItemsCatalog] = useState<ItemOption[]>([])
  const [userCtx, setUserCtx] = useState<UserTransferContext | null>(null)

  const [fromStoreId, setFromStoreId] = useState<string>('')
  const [toStoreId, setToStoreId] = useState<string>('')
  const [transferDate, setTransferDate] = useState<string>('')
  const [reason, setReason] = useState<'emergency' | 'loan' | 'rebalance' | 'other'>('loan')
  const [carrierName, setCarrierName] = useState<string>('')
  const [notes, setNotes] = useState<string>('')

  const [categoryFilter, setCategoryFilter] = useState<string>('all')
  const [itemSearch, setItemSearch] = useState<string>('')
  const [draftLines, setDraftLines] = useState<DraftLine[]>([
    { key: 'line-0', inventoryItemId: '', quantity: '1' },
  ])

  const loadData = useCallback(async () => {
    setLoading(true)
    try {
      const qs = new URLSearchParams({ includeCatalog: '1' })
      if (defaultStoreId && defaultStoreId > 0) {
        qs.set('storeId', String(defaultStoreId))
      }
      const res = await fetch(`/api/inventory/transfers?${qs.toString()}`, {
        credentials: 'include',
        headers: buildAuthHeaders(),
      })
      const json = await res.json()
      if (!res.ok) {
        setFeedback({ ok: false, text: String(json?.error || `HTTP ${res.status}`) })
        return
      }
      const formattedStores: StoreOption[] = sortStoresAlphabetically(
        (json.storesCatalog || []).map((s: StoreOption) => ({
          id: s.id,
          name: formatStoreDisplayName({ id: s.id, name: s.name }) || s.name,
        })),
        (s) => s.name
      )
      setStoresCatalog(formattedStores)
      setItemsCatalog(json.itemsCatalog || [])
      setVouchers(
        (json.vouchers || []).map((v: StoreTransferVoucher) => ({
          ...v,
          fromStoreName: formatStoreDisplayName({ id: v.fromStoreId, name: v.fromStoreName }) || v.fromStoreName,
          toStoreName: formatStoreDisplayName({ id: v.toStoreId, name: v.toStoreName }) || v.toStoreName,
        }))
      )
      if (json.userContext) {
        setUserCtx(json.userContext)
        setTransferDate((prev) => prev || json.userContext.todayLA || '')
        const preferredFrom = defaultStoreId || json.userContext.userStoreId
        if (preferredFrom) {
          setFromStoreId((prev) => prev || String(preferredFrom))
        }
      }
      if (defaultIngredientId) {
        setDraftLines((prev) => {
          if (prev.length === 1 && !prev[0].inventoryItemId) {
            return [{ ...prev[0], inventoryItemId: defaultIngredientId }]
          }
          return prev
        })
      }
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setLoading(false)
    }
  }, [defaultStoreId, defaultIngredientId])

  useEffect(() => {
    if (isOpen) {
      setFeedback(null)
      loadData()
    }
  }, [isOpen, loadData])

  const itemById = useMemo(() => {
    const m = new Map<string, ItemOption>()
    for (const it of itemsCatalog) m.set(it.id, it)
    return m
  }, [itemsCatalog])

  const filteredItems = useMemo(() => {
    const q = itemSearch.trim().toLowerCase()
    return itemsCatalog.filter((it) => {
      if (categoryFilter !== 'all' && it.catalogGroup !== categoryFilter) return false
      if (!q) return true
      return (
        it.name.toLowerCase().includes(q) ||
        (it.sku && it.sku.toLowerCase().includes(q)) ||
        (it.categoryName && it.categoryName.toLowerCase().includes(q))
      )
    })
  }, [itemsCatalog, itemSearch, categoryFilter])

  const draftEstimatedTotalUsd = useMemo(() => {
    let sum = 0
    for (const ln of draftLines) {
      const it = itemById.get(ln.inventoryItemId)
      const q = Number(ln.quantity)
      if (it && Number.isFinite(q) && q > 0) {
        sum += q * (it.unitCostUsd || 0)
      }
    }
    return Math.round(sum * 100) / 100
  }, [draftLines, itemById])

  const pendingVouchers = useMemo(
    () => vouchers.filter((v) => v.status === 'pending'),
    [vouchers]
  )

  const validDraftLines = useMemo(
    () =>
      draftLines.filter(
        (ln) => ln.inventoryItemId && Number.isFinite(Number(ln.quantity)) && Number(ln.quantity) > 0
      ),
    [draftLines]
  )

  const handleAddLine = () => {
    if (draftLines.length >= 30) return
    setDraftLines((prev) => [
      ...prev,
      { key: `line-${Date.now()}-${prev.length}`, inventoryItemId: '', quantity: '1' },
    ])
  }

  const handleRemoveLine = (key: string) => {
    setDraftLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.key !== key)))
  }

  const handleUpdateLine = (key: string, field: 'inventoryItemId' | 'quantity', value: string) => {
    setDraftLines((prev) => prev.map((l) => (l.key === key ? { ...l, [field]: value } : l)))
  }

  const handleSwapStores = () => {
    setFromStoreId(toStoreId)
    setToStoreId(fromStoreId)
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (validDraftLines.length === 0) return
    setSubmitting(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/inventory/transfers', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders(),
        body: JSON.stringify({
          from_store_id: Number(fromStoreId),
          to_store_id: Number(toStoreId),
          transfer_date: transferDate,
          reason,
          carrier_name: carrierName.trim() || null,
          notes: notes.trim() || null,
          items: validDraftLines.map((ln) => ({
            inventory_item_id: ln.inventoryItemId,
            quantity: Number(ln.quantity),
          })),
        }),
      })
      const json = await res.json()
      if (!res.ok) {
        setFeedback({ ok: false, text: String(json?.error || `HTTP ${res.status}`) })
        return
      }
      const isConfirmed = json?.status === 'confirmed'
      const folioTag = json?.folioCode ? ` [${json.folioCode}]` : ''
      const baseMsg = isConfirmed
        ? t('food_cost.store_transfers.created_ok_confirmed')
        : t('food_cost.store_transfers.created_ok_pending')
      const notifyExtra =
        json?.notifications?.emailSent || (json?.notifications?.bellInserted || 0) > 0
          ? ` ${t('food_cost.store_transfers.email_notified_ok')}`
          : ''
      setFeedback({ ok: true, text: `${baseMsg}${folioTag}${notifyExtra}` })
      setDraftLines([{ key: `line-${Date.now()}`, inventoryItemId: '', quantity: '1' }])
      setCarrierName('')
      setNotes('')
      await loadData()
      onTransfersUpdated?.()
      if (createOnly) {
        setTimeout(() => onClose(), 700)
      }
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setSubmitting(false)
    }
  }

  const handleVoucherDecision = async (transferGroupId: string, action: 'confirm' | 'reject') => {
    setActionId(transferGroupId)
    setFeedback(null)
    try {
      const res = await fetch('/api/inventory/transfers', {
        method: 'PATCH',
        credentials: 'include',
        headers: buildAuthHeaders(),
        body: JSON.stringify({ transfer_group_id: transferGroupId, action }),
      })
      const json = await res.json()
      if (!res.ok) {
        setFeedback({ ok: false, text: String(json?.error || `HTTP ${res.status}`) })
        return
      }
      await loadData()
      onTransfersUpdated?.()
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setActionId(null)
    }
  }

  const handleVoucherDelete = async (transferGroupId: string) => {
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
      await loadData()
      onTransfersUpdated?.()
    } catch (err: any) {
      setFeedback({ ok: false, text: String(err?.message || 'Error') })
    } finally {
      setActionId(null)
    }
  }

  if (!isOpen) return null

  const isAccountingReadOnly =
    userCtx?.role === 'accounting' || userCtx?.role === 'contador'

  const renderStatusBadge = (status: string) => {
    if (status === 'confirmed') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
          {t('food_cost.store_transfers.status_confirmed')}
        </span>
      )
    }
    if (status === 'rejected') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-300">
          {t('food_cost.store_transfers.status_rejected')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
        {t('food_cost.store_transfers.status_pending')}
      </span>
    )
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3 bg-slate-50/90 dark:bg-slate-900">
          <div>
            <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
              <ArrowRightLeft className="w-5 h-5 text-red-600 dark:text-red-400" />
              {t('food_cost.store_transfers.modal_title')}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              {t('food_cost.store_transfers.modal_subtitle')}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {showOpenFullModuleLink && (
              <Link
                href="/inventory/transfers"
                onClick={onClose}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 text-xs font-extrabold transition-colors"
              >
                <span>{t('food_cost.store_transfers.open_full_module_btn')}</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </Link>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-5 flex-1">
          {feedback && (
            <div
              className={`rounded-xl px-4 py-3 text-xs font-bold border ${
                feedback.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200'
                  : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* Pending Confirmations (unless createOnly) */}
          {!createOnly && pendingVouchers.length > 0 && (
            <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20 p-4 space-y-2.5">
              <div className="text-xs font-black uppercase tracking-wider text-amber-900 dark:text-amber-300">
                ⏳ {t('food_cost.store_transfers.pending_section')} ({pendingVouchers.length})
              </div>
              <div className="space-y-2">
                {pendingVouchers.map((pv) => (
                  <div
                    key={pv.transferGroupId}
                    className="flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-slate-900 rounded-xl px-3.5 py-2.5 border border-amber-200 dark:border-amber-900/60"
                  >
                    <div className="text-xs space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[11px] font-black px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {pv.folioCode}
                        </span>
                        <span className="font-black text-slate-900 dark:text-white">
                          {pv.fromStoreName} → {pv.toStoreName}
                        </span>
                        <span className="text-slate-500">({pv.transferDate})</span>
                        <span className="font-black text-emerald-700 dark:text-emerald-400">
                          {formatUsd(pv.totalCostUsd)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-400">
                        {pv.items.map((it) => `${it.quantity}× ${it.itemName}`).join(' · ')}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {pv.canConfirm && !isAccountingReadOnly && (
                        <button
                          type="button"
                          disabled={actionId === pv.transferGroupId}
                          onClick={() => handleVoucherDecision(pv.transferGroupId, 'confirm')}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          {t('food_cost.store_transfers.confirm_btn')}
                        </button>
                      )}
                      {!isAccountingReadOnly && (
                        <button
                          type="button"
                          disabled={actionId === pv.transferGroupId}
                          onClick={() => handleVoucherDecision(pv.transferGroupId, 'reject')}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                        >
                          {t('food_cost.store_transfers.reject_btn')}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* New Multi-Item Transfer Form */}
          {!isAccountingReadOnly && (
            <form
              onSubmit={handleCreate}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/30 p-4 space-y-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-300">
                  {t('food_cost.store_transfers.new_section')}
                </div>
                <span className="text-xs font-black text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/60 px-2.5 py-1 rounded-lg border border-indigo-200 dark:border-indigo-800">
                  {t('food_cost.store_transfers.voucher_subtotal_label')}: {formatUsd(draftEstimatedTotalUsd)}
                </span>
              </div>

              {/* Stores Row */}
              <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-2.5 items-end">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('food_cost.store_transfers.from_store')}
                  </label>
                  <select
                    required
                    value={fromStoreId}
                    onChange={(e) => setFromStoreId(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100"
                  >
                    <option value="">{t('food_cost.store_transfers.select_store')}</option>
                    {storesCatalog.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleSwapStores}
                  title="Intercambiar"
                  className="self-end mb-0.5 p-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 hover:text-indigo-600 cursor-pointer"
                >
                  <ArrowLeftRight className="w-4 h-4" />
                </button>

                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('food_cost.store_transfers.to_store')}
                  </label>
                  <select
                    required
                    value={toStoreId}
                    onChange={(e) => setToStoreId(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100"
                  >
                    <option value="">{t('food_cost.store_transfers.select_store')}</option>
                    {storesCatalog
                      .filter((s) => String(s.id) !== fromStoreId)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              {/* Metadata Row: Date, Reason, Carrier */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('food_cost.store_transfers.date_label')}
                  </label>
                  <input
                    required
                    type="date"
                    value={transferDate}
                    max={userCtx?.todayLA || undefined}
                    onChange={(e) => setTransferDate(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('food_cost.store_transfers.reason_label')}
                  </label>
                  <select
                    value={reason}
                    onChange={(e) => setReason(e.target.value as any)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100"
                  >
                    <option value="loan">{t('food_cost.store_transfers.reason_loan')}</option>
                    <option value="emergency">{t('food_cost.store_transfers.reason_emergency')}</option>
                    <option value="rebalance">{t('food_cost.store_transfers.reason_rebalance')}</option>
                    <option value="other">{t('food_cost.store_transfers.reason_other')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1">
                    <Truck className="w-3.5 h-3.5 text-slate-400" />
                    <span>{t('food_cost.store_transfers.carrier_label')}</span>
                  </label>
                  <input
                    type="text"
                    value={carrierName}
                    onChange={(e) => setCarrierName(e.target.value)}
                    placeholder={t('food_cost.store_transfers.carrier_placeholder')}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              {/* Filter & Multi-Item Lines */}
              <div className="space-y-2.5 pt-1 border-t border-slate-200 dark:border-slate-700/70">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-black text-slate-700 dark:text-slate-200">
                    {t('food_cost.store_transfers.voucher_items_label')} ({draftLines.length})
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={categoryFilter}
                      onChange={(e) => setCategoryFilter(e.target.value)}
                      className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-bold text-slate-700 dark:text-slate-200"
                    >
                      <option value="all">{t('food_cost.store_transfers.category_filter_all')}</option>
                      <option value="daily">{t('food_cost.store_transfers.cat_daily')}</option>
                      <option value="disposables">{t('food_cost.store_transfers.cat_disposables')}</option>
                      <option value="cleaning">{t('food_cost.store_transfers.cat_cleaning')}</option>
                      <option value="beverages">{t('food_cost.store_transfers.cat_beverages')}</option>
                      <option value="food">{t('food_cost.store_transfers.cat_food')}</option>
                      <option value="other">{t('food_cost.store_transfers.cat_other')}</option>
                    </select>
                    <input
                      type="text"
                      value={itemSearch}
                      onChange={(e) => setItemSearch(e.target.value)}
                      placeholder={t('food_cost.store_transfers.item_search_placeholder')}
                      className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] text-slate-800 dark:text-slate-100 w-52"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  {draftLines.map((ln) => {
                    const selectedMeta = itemById.get(ln.inventoryItemId)
                    const lineQty = Number(ln.quantity) || 0
                    const lineSubtotal = selectedMeta
                      ? Math.round(lineQty * selectedMeta.unitCostUsd * 100) / 100
                      : 0
                    // Keep currently selected item visible even if filtered out
                    const optionsForRow =
                      selectedMeta && !filteredItems.some((fi) => fi.id === selectedMeta.id)
                        ? [selectedMeta, ...filteredItems]
                        : filteredItems

                    return (
                      <div
                        key={ln.key}
                        className="grid grid-cols-1 sm:grid-cols-[1fr_110px_96px_auto] gap-2 items-center bg-white dark:bg-slate-900 p-2 rounded-xl border border-slate-200 dark:border-slate-700"
                      >
                        <select
                          required
                          value={ln.inventoryItemId}
                          onChange={(e) => handleUpdateLine(ln.key, 'inventoryItemId', e.target.value)}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100"
                        >
                          <option value="">{t('food_cost.store_transfers.select_item')}</option>
                          {optionsForRow.map((it) => (
                            <option key={it.id} value={it.id}>
                              {it.name} {it.unitDesc ? `${it.unitDesc}` : ''} {it.sku ? `[${it.sku}]` : ''} — {formatUsd(it.unitCostUsd)}
                            </option>
                          ))}
                        </select>

                        <input
                          required
                          type="number"
                          min="0.25"
                          max="500"
                          step="0.25"
                          value={ln.quantity}
                          onChange={(e) => handleUpdateLine(ln.key, 'quantity', e.target.value)}
                          aria-label={t('food_cost.store_transfers.qty_label')}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-black text-right text-slate-900 dark:text-white"
                        />

                        <div className="text-right text-xs font-black text-emerald-700 dark:text-emerald-400 px-1 whitespace-nowrap">
                          {formatUsd(lineSubtotal)}
                        </div>

                        <button
                          type="button"
                          disabled={draftLines.length <= 1}
                          onClick={() => handleRemoveLine(ln.key)}
                          title={t('food_cost.store_transfers.remove_item_btn')}
                          className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-30 cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )
                  })}
                </div>

                <button
                  type="button"
                  onClick={handleAddLine}
                  disabled={draftLines.length >= 30}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-dashed border-indigo-400 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-xs font-extrabold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('food_cost.store_transfers.add_item_btn')}</span>
                </button>
              </div>

              {/* Notes + Submit */}
              <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3 pt-1">
                <div className="flex-1">
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('food_cost.store_transfers.notes_label')}
                  </label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder={t('food_cost.store_transfers.notes_placeholder')}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
                <button
                  type="submit"
                  disabled={
                    submitting ||
                    !fromStoreId ||
                    !toStoreId ||
                    fromStoreId === toStoreId ||
                    validDraftLines.length === 0
                  }
                  className="px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer transition-all whitespace-nowrap"
                >
                  {submitting
                    ? t('food_cost.store_transfers.saving_btn')
                    : t('food_cost.store_transfers.submit_btn')}
                </button>
              </div>
            </form>
          )}

          {/* Compact History Table (unless createOnly) */}
          {!createOnly && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-300">
                  {t('food_cost.store_transfers.history_section')}
                </span>
                <button
                  type="button"
                  onClick={loadData}
                  disabled={loading}
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>

              {vouchers.length === 0 ? (
                <div className="text-center py-6 text-xs text-slate-500 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
                  {t('food_cost.store_transfers.empty_history')}
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-bold">
                      <tr>
                        <th className="px-3 py-2">{t('food_cost.store_transfers.col_folio')}</th>
                        <th className="px-3 py-2">{t('food_cost.store_transfers.col_date')}</th>
                        <th className="px-3 py-2">{t('food_cost.store_transfers.col_flow')}</th>
                        <th className="px-3 py-2">{t('food_cost.store_transfers.col_item')}</th>
                        <th className="px-3 py-2 text-right">{t('food_cost.store_transfers.col_value_usd')}</th>
                        <th className="px-3 py-2">{t('food_cost.store_transfers.col_status')}</th>
                        <th className="px-3 py-2 text-right">{t('food_cost.store_transfers.col_actions')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {vouchers.slice(0, 25).map((v) => {
                        const canDelete =
                          Boolean(userCtx?.isGlobal) ||
                          (v.status === 'pending' && userCtx?.userId !== null && v.createdByUserId === userCtx?.userId)
                        return (
                          <tr key={v.transferGroupId} className="bg-white dark:bg-slate-900">
                            <td className="px-3 py-2 font-mono text-[11px] font-black text-slate-700 dark:text-slate-300 whitespace-nowrap">
                              {v.folioCode}
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              {v.transferDate}
                            </td>
                            <td className="px-3 py-2 font-bold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {v.fromStoreName} → {v.toStoreName}
                            </td>
                            <td className="px-3 py-2 text-slate-700 dark:text-slate-300">
                              <div className="font-semibold">
                                {v.items.map((it) => `${it.quantity}× ${it.itemName}`).join(', ')}
                              </div>
                              {(v.carrierName || v.notes) && (
                                <div className="text-[11px] text-slate-400">
                                  {[v.carrierName, v.notes].filter(Boolean).join(' · ')}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right font-black text-slate-900 dark:text-white whitespace-nowrap">
                              {formatUsd(v.totalCostUsd)}
                            </td>
                            <td className="px-3 py-2">{renderStatusBadge(v.status)}</td>
                            <td className="px-3 py-2 text-right">
                              {canDelete && (
                                <button
                                  type="button"
                                  disabled={actionId === v.transferGroupId}
                                  onClick={() => handleVoucherDelete(v.transferGroupId)}
                                  title={t('food_cost.store_transfers.delete_btn')}
                                  className="p-1 rounded-md text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold cursor-pointer"
          >
            {t('food_cost.store_transfers.close_btn')}
          </button>
        </div>
      </div>
    </div>
  )
}
