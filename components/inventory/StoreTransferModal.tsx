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
 *
 * @notes
 * - [2026-12-02] Renderizado vía `createPortal(..., document.body)` con `z-[9990]` y optimización móvil
 *   (`max-h-[94dvh]`, `text-base sm:text-xs` anti-zoom iOS, píldoras deslizables y footer `safe-area-inset-bottom`)
 *   para evitar que `BottomTabBar` (`z-50`) o el botón flotante cubran el pie del modal en teléfonos.
 * - [2026-12-02] Reemplazado selector `<select>` largo por buscador instantáneo sin acentos, píldoras de categoría
 *   (Más Usados, 8 Carnes oficiales, Orden Diaria, Bebidas, Desechables, Limpieza, Uniformes, Todos), cuadrícula
 *   visual de 1 toque y carrito con botones `−`/`+` para encontrar cualquier producto en 1–2 segundos.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import {
  ArrowLeftRight,
  ArrowRightLeft,
  Check,
  ExternalLink,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Truck,
  X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { formatIsoToUsDate } from '@/lib/us-date-format'
import UsDateInput from '@/components/ui/UsDateInput'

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
  isActiveMeat?: boolean
  priorityRank?: number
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

function normalizeSearchText(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9.\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const BILINGUAL_SEARCH_SYNONYMS: Array<[RegExp, string]> = [
  [/\bcorn\b|\b1100\b/, 'maiz tacos'],
  [/\bflour\b|\b043w\b|\b358\b/, 'harina'],
  [/\b13\b.*\bflour\b|\b358-9673bt\b/, 'burrito burritos harina grande'],
  [/\b8\s*in\b|\b043w\b/, 'harina quesadilla regular'],
  [/\barroz\b/, 'rice'],
  [/\bfrijol\b/, 'beans bean'],
  [/\baguacate\b/, 'avocado guacamole'],
  [/\bcrema\b/, 'sour cream'],
  [/\bmayonesa\b/, 'mayo mayonnaise'],
  [/\bqueso\b/, 'cheese'],
  [/\bpollo\b/, 'chicken'],
  [/\basada\b/, 'beef steak carne'],
  [/\blettuce\b|\blechuga\b/, 'lechuga lettuce'],
  [/\blima\b|\blimon\b/, 'lime lemon limon lima'],
  [/\bcup\b|\bvaso\b/, 'vaso cup'],
  [/\blid\b|\btapa\b/, 'tapa lid'],
  [/\bbag\b|\bbolsa\b/, 'bolsa bag'],
  [/\bnapkin\b|\bservilleta\b/, 'servilleta napkin'],
  [/\bcontainer\b/, 'contenedor vaso envase'],
  [/\bfork\b|\bspoon\b|\bcutlery\b/, 'tenedor cuchara cubierto'],
  [/\bstraw\b|\bpopote\b/, 'popote straw'],
  [/\bchamarra\b|\bjacket\b/, 'chamarra jacket'],
  [/\bcamisa\b|\bpolo\b|\bshirt\b/, 'camisa polo shirt uniforme'],
]

function buildItemSearchHaystack(it: ItemOption): string {
  const base = normalizeSearchText(`${it.name} ${it.sku || ''} ${it.unitDesc || ''} ${it.categoryName || ''}`)
  const extras: string[] = []
  for (const [rx, syn] of BILINGUAL_SEARCH_SYNONYMS) {
    if (rx.test(base)) extras.push(syn)
  }
  return extras.length > 0 ? `${base} ${extras.join(' ')}` : base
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

  const [categoryFilter, setCategoryFilter] = useState<string>('popular')
  const [itemSearch, setItemSearch] = useState<string>('')
  const [draftLines, setDraftLines] = useState<DraftLine[]>([])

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
          if (prev.length === 0) {
            return [{ key: `line-init-${defaultIngredientId}`, inventoryItemId: defaultIngredientId, quantity: '1' }]
          }
          if (prev.some((l) => l.inventoryItemId === defaultIngredientId)) return prev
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
      setItemSearch('')
      loadData()
    }
  }, [isOpen, loadData])

  const itemById = useMemo(() => {
    const m = new Map<string, ItemOption>()
    for (const it of itemsCatalog) m.set(it.id, it)
    return m
  }, [itemsCatalog])

  const draftLinesByItemId = useMemo(() => {
    const m = new Map<string, DraftLine>()
    for (const ln of draftLines) {
      if (ln.inventoryItemId) m.set(ln.inventoryItemId, ln)
    }
    return m
  }, [draftLines])

  const isSearchingCatalog = itemSearch.trim().length > 0

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {
      popular: 0,
      meats: 0,
      daily: 0,
      beverages: 0,
      disposables: 0,
      cleaning: 0,
      uniforms: 0,
      all: itemsCatalog.length,
    }
    for (const it of itemsCatalog) {
      const rank = it.priorityRank ?? 90
      if (rank <= 35 || it.isActiveMeat) counts.popular += 1
      if (it.catalogGroup in counts) {
        counts[it.catalogGroup] += 1
      }
    }
    return counts
  }, [itemsCatalog])

  const itemSearchHaystackById = useMemo(() => {
    const m = new Map<string, string>()
    for (const it of itemsCatalog) {
      m.set(it.id, buildItemSearchHaystack(it))
    }
    return m
  }, [itemsCatalog])

  const filteredItems = useMemo(() => {
    const qNorm = normalizeSearchText(itemSearch)
    if (qNorm) {
      const tokens = qNorm.split(' ').filter(Boolean)
      return itemsCatalog.filter((it) => {
        const hay = itemSearchHaystackById.get(it.id) || ''
        return tokens.every((tok) => hay.includes(tok))
      })
    }
    if (categoryFilter === 'all') return itemsCatalog
    if (categoryFilter === 'popular') {
      return itemsCatalog.filter((it) => (it.priorityRank ?? 90) <= 35 || it.isActiveMeat)
    }
    return itemsCatalog.filter((it) => it.catalogGroup === categoryFilter)
  }, [itemsCatalog, itemSearchHaystackById, itemSearch, categoryFilter])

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

  const handleSelectOrIncrementItem = (itemId: string) => {
    setDraftLines((prev) => {
      const existing = prev.find((l) => l.inventoryItemId === itemId)
      if (existing) {
        const curQty = Number(existing.quantity) || 0
        const nextQty = Math.min(500, Math.round((curQty + 1) * 100) / 100)
        return prev.map((l) =>
          l.inventoryItemId === itemId ? { ...l, quantity: String(nextQty) } : l
        )
      }
      if (prev.length >= 30) return prev
      return [
        ...prev,
        { key: `line-${Date.now()}-${itemId}`, inventoryItemId: itemId, quantity: '1' },
      ]
    })
  }

  const handleStepLineQty = (itemId: string, delta: number) => {
    setDraftLines((prev) => {
      const target = prev.find((l) => l.inventoryItemId === itemId)
      if (!target) {
        if (delta > 0 && prev.length < 30) {
          return [
            ...prev,
            { key: `line-${Date.now()}-${itemId}`, inventoryItemId: itemId, quantity: '1' },
          ]
        }
        return prev
      }
      const cur = Number(target.quantity) || 0
      const next = Math.round((cur + delta) * 100) / 100
      if (next <= 0) {
        return prev.filter((l) => l.inventoryItemId !== itemId)
      }
      const clamped = Math.min(500, Math.max(0.25, next))
      return prev.map((l) =>
        l.inventoryItemId === itemId ? { ...l, quantity: String(clamped) } : l
      )
    })
  }

  const handleRemoveLine = (key: string) => {
    setDraftLines((prev) => prev.filter((l) => l.key !== key))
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
      setDraftLines([])
      setItemSearch('')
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

  if (!isOpen || typeof document === 'undefined') return null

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

  return createPortal(
    <div className="fixed inset-0 z-[9990] bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-4xl w-full max-h-[94dvh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-3.5 sm:px-5 py-3.5 sm:py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-2.5 sm:gap-3 bg-slate-50/90 dark:bg-slate-900">
          <div className="min-w-0">
            <h2 className="text-sm sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
              <ArrowRightLeft className="w-4 h-4 sm:w-5 sm:h-5 text-red-600 dark:text-red-400 shrink-0" />
              <span className="truncate">{t('food_cost.store_transfers.modal_title')}</span>
            </h2>
            <p className="text-[11px] sm:text-xs text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">
              {t('food_cost.store_transfers.modal_subtitle')}
            </p>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {showOpenFullModuleLink && (
              <Link
                href="/inventory/transfers"
                onClick={onClose}
                className="inline-flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 text-[11px] sm:text-xs font-extrabold transition-colors"
              >
                <span className="hidden sm:inline">{t('food_cost.store_transfers.open_full_module_btn')}</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </Link>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-2 sm:p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-3.5 sm:p-5 overflow-y-auto overscroll-contain space-y-4 sm:space-y-5 flex-1">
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
                        <span className="text-slate-500">({formatIsoToUsDate(pv.transferDate)})</span>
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
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 sm:py-2 text-base sm:text-xs font-semibold text-slate-800 dark:text-slate-100"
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
                  title={t('food_cost.store_transfers.swap_stores_tooltip')}
                  aria-label={t('food_cost.store_transfers.swap_stores_tooltip')}
                  className="justify-self-center md:self-end mb-0.5 p-2.5 md:p-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 hover:text-indigo-600 cursor-pointer"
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
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 sm:py-2 text-base sm:text-xs font-semibold text-slate-800 dark:text-slate-100"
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
                  <UsDateInput
                    required
                    value={transferDate}
                    maxDate={userCtx?.todayLA || undefined}
                    onChange={setTransferDate}
                    ariaLabel={t('food_cost.store_transfers.date_label')}
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('food_cost.store_transfers.reason_label')}
                  </label>
                  <select
                    value={reason}
                    onChange={(e) => setReason(e.target.value as any)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 sm:py-2 text-base sm:text-xs font-semibold text-slate-800 dark:text-slate-100"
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
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 sm:py-2 text-base sm:text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              {/* Visual Search, Category Pills, 1-Tap Catalog Grid & Selected Voucher Cart */}
              <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-700/70">
                {/* Prominent Search Input */}
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={itemSearch}
                    onChange={(e) => setItemSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (filteredItems.length > 0) {
                          handleSelectOrIncrementItem(filteredItems[0].id)
                          setItemSearch('')
                        }
                      }
                    }}
                    placeholder={t('food_cost.store_transfers.picker_search_placeholder')}
                    className="w-full pl-9 pr-9 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-base sm:text-xs font-semibold text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                  {itemSearch && (
                    <button
                      type="button"
                      onClick={() => setItemSearch('')}
                      aria-label={t('food_cost.store_transfers.picker_clear_search')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {/* Category Pills (or Live Global Search Indicator) */}
                {isSearchingCatalog ? (
                  <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-slate-600 dark:text-slate-300 px-1">
                    <span>
                      {t('food_cost.store_transfers.picker_searching_all_hint')} ·{' '}
                      <strong className="text-slate-900 dark:text-white">
                        {t('food_cost.store_transfers.picker_results_count').replace(
                          '{n}',
                          String(filteredItems.length)
                        )}
                      </strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => setItemSearch('')}
                      className="text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                    >
                      {t('food_cost.store_transfers.picker_clear_search')}
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
                    {(
                      [
                        { id: 'popular', label: t('food_cost.store_transfers.cat_popular'), count: categoryCounts.popular },
                        { id: 'meats', label: t('food_cost.store_transfers.cat_meats'), count: categoryCounts.meats },
                        { id: 'daily', label: t('food_cost.store_transfers.cat_daily'), count: categoryCounts.daily },
                        { id: 'beverages', label: t('food_cost.store_transfers.cat_beverages'), count: categoryCounts.beverages },
                        { id: 'disposables', label: t('food_cost.store_transfers.cat_disposables'), count: categoryCounts.disposables },
                        { id: 'cleaning', label: t('food_cost.store_transfers.cat_cleaning'), count: categoryCounts.cleaning },
                        { id: 'uniforms', label: t('food_cost.store_transfers.cat_uniforms'), count: categoryCounts.uniforms },
                        { id: 'all', label: t('food_cost.store_transfers.category_filter_all'), count: categoryCounts.all },
                      ] as const
                    )
                      .filter((pill) => pill.id === 'all' || pill.id === 'popular' || pill.count > 0)
                      .map((pill) => {
                        const isActive = categoryFilter === pill.id
                        return (
                          <button
                            key={pill.id}
                            type="button"
                            onClick={() => setCategoryFilter(pill.id)}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-bold border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              isActive
                                ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                                : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            <span>{pill.label}</span>
                            <span
                              className={`px-1.5 py-0.5 rounded-full text-[10px] font-extrabold tabular-nums ${
                                isActive
                                  ? 'bg-white/20 text-white'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                              }`}
                            >
                              {pill.count}
                            </span>
                          </button>
                        )
                      })}
                  </div>
                )}

                {/* 1-Tap Scrollable Product Grid */}
                <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-950/60 p-2">
                  {filteredItems.length === 0 ? (
                    <div className="py-6 text-center text-xs font-semibold text-slate-500 dark:text-slate-400">
                      {t('food_cost.store_transfers.picker_empty_search')}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {filteredItems.map((it) => {
                        const inCartLine = draftLinesByItemId.get(it.id)
                        const cartQty = inCartLine ? Number(inCartLine.quantity) || 0 : 0
                        const isAdded = Boolean(inCartLine)
                        return (
                          <div
                            key={it.id}
                            onClick={() => {
                              if (!isAdded) handleSelectOrIncrementItem(it.id)
                            }}
                            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 transition-colors ${
                              isAdded
                                ? 'bg-red-50/60 dark:bg-red-950/25 border-red-300 dark:border-red-800'
                                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-red-300 dark:hover:border-red-700 hover:bg-slate-50/80 dark:hover:bg-slate-800/60 cursor-pointer'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-xs font-bold text-slate-900 dark:text-white leading-tight truncate">
                                  {it.name}
                                </span>
                                {it.isActiveMeat && (
                                  <span className="shrink-0 px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 text-[9px] font-extrabold uppercase">
                                    {t('food_cost.store_transfers.picker_official_meat_badge')}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                                {it.unitDesc && <span className="truncate">{it.unitDesc}</span>}
                                {it.sku && (
                                  <span className="font-mono px-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 shrink-0">
                                    {it.sku}
                                  </span>
                                )}
                                <span className="font-bold text-slate-700 dark:text-slate-300 shrink-0 tabular-nums">
                                  · {formatUsd(it.unitCostUsd)}
                                </span>
                              </div>
                            </div>

                            {isAdded ? (
                              <div
                                className="flex items-center gap-1 shrink-0"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  onClick={() => handleStepLineQty(it.id, -1)}
                                  className="w-7 h-7 inline-flex items-center justify-center rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                                >
                                  <Minus className="w-3.5 h-3.5" />
                                </button>
                                <span className="min-w-[28px] text-center text-xs font-black text-red-700 dark:text-red-300 tabular-nums">
                                  {cartQty}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleStepLineQty(it.id, 1)}
                                  className="w-7 h-7 inline-flex items-center justify-center rounded-lg bg-red-600 hover:bg-red-700 text-white cursor-pointer"
                                >
                                  <Plus className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={draftLines.length >= 30}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleSelectOrIncrementItem(it.id)
                                }}
                                className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-red-600 text-slate-800 hover:text-white dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-red-600 text-[11px] font-bold transition-colors disabled:opacity-40 cursor-pointer"
                              >
                                <Plus className="w-3 h-3" />
                                <span>{t('food_cost.store_transfers.picker_add_btn')}</span>
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Selected Voucher Cart */}
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-black text-slate-700 dark:text-slate-200">
                      {t('food_cost.store_transfers.voucher_items_label')} ({validDraftLines.length})
                    </span>
                    {draftLines.length > 0 && (
                      <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {formatUsd(draftEstimatedTotalUsd)}
                      </span>
                    )}
                  </div>

                  {draftLines.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white/70 dark:bg-slate-900/50 px-4 py-4 text-center text-xs font-semibold text-slate-500 dark:text-slate-400">
                      {t('food_cost.store_transfers.picker_empty_cart')}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {draftLines.map((ln) => {
                        const selectedMeta = itemById.get(ln.inventoryItemId)
                        const lineQty = Number(ln.quantity) || 0
                        const lineSubtotal = selectedMeta
                          ? Math.round(lineQty * selectedMeta.unitCostUsd * 100) / 100
                          : 0

                        return (
                          <div
                            key={ln.key}
                            className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 bg-white dark:bg-slate-900 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                {selectedMeta?.name || ln.inventoryItemId}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">
                                {selectedMeta?.unitDesc && <span>{selectedMeta.unitDesc}</span>}
                                {selectedMeta?.sku && (
                                  <span className="font-mono text-slate-600 dark:text-slate-300">
                                    [{selectedMeta.sku}]
                                  </span>
                                )}
                                {selectedMeta && (
                                  <span className="tabular-nums">
                                    · {formatUsd(selectedMeta.unitCostUsd)}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleStepLineQty(ln.inventoryItemId, -1)}
                                className="w-8 h-8 sm:w-7 sm:h-7 inline-flex items-center justify-center rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                              >
                                <Minus className="w-3.5 h-3.5" />
                              </button>
                              <input
                                required
                                type="number"
                                min="0.25"
                                max="500"
                                step="0.25"
                                value={ln.quantity}
                                onChange={(e) => handleUpdateLine(ln.key, 'quantity', e.target.value)}
                                aria-label={t('food_cost.store_transfers.qty_label')}
                                className="w-16 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-base sm:text-xs font-black text-center text-slate-900 dark:text-white tabular-nums"
                              />
                              <button
                                type="button"
                                onClick={() => handleStepLineQty(ln.inventoryItemId, 1)}
                                className="w-8 h-8 sm:w-7 sm:h-7 inline-flex items-center justify-center rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>

                              <div className="w-16 sm:w-20 text-right text-xs font-black text-emerald-700 dark:text-emerald-400 tabular-nums whitespace-nowrap">
                                {formatUsd(lineSubtotal)}
                              </div>

                              <button
                                type="button"
                                onClick={() => handleRemoveLine(ln.key)}
                                title={t('food_cost.store_transfers.remove_item_btn')}
                                className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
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
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 sm:py-2 text-base sm:text-xs text-slate-800 dark:text-slate-100"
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
                  className="px-5 py-3 sm:py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm sm:text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer transition-all whitespace-nowrap"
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

              {loading && vouchers.length === 0 ? (
                <div className="border border-slate-200 dark:border-slate-800 rounded-xl">
                  <SurpriseLoader size="sm" className="min-h-[150px] py-4" />
                </div>
              ) : vouchers.length === 0 ? (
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
                              {formatIsoToUsDate(v.transferDate)}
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
        <div className="px-3.5 sm:px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="w-full sm:w-auto px-4 py-2.5 sm:py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold cursor-pointer"
          >
            {t('food_cost.store_transfers.close_btn')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
