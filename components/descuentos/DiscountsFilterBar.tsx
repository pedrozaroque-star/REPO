'use client'

/**
 * @module components/descuentos/DiscountsFilterBar
 * @description Barra de filtros nativa SM TEG para el módulo de **Auditoría de Descuentos**
 *   (`/admin/auditoria-descuentos`) de **Tacos Gavilan**.
 *
 * @businessRules
 * - Superficie clara `bg-white dark:bg-slate-900` con inputs legibles y foco rojo corporativo (`red-600`).
 * - Selector de sucursales estrictamente A–Z sin `#` (`sortStoreOptions`).
 * - Rango de fechas en formato estadounidense (`MM/DD/YYYY`) con tope de `95` días (`maxDays={95}`)
 *   y límite superior en el día laboral activo de `America/Los_Angeles` (`maxDate={todayLA}`).
 * - Reemplaza por completo los `alert()` nativos con un *banner* de retroalimentación descartable en línea.
 * - 100% bilingüe (`ES`/`EN`) vía `useLanguage()` (`descuentos.*`).
 *
 * @dataFlow
 * - Props controladas desde `app/admin/auditoria-descuentos/page.tsx` → callbacks de cambio de filtros,
 *   atajos de fecha, búsqueda con *debounce* (280 ms), reinicio y actualización.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  Store,
  X,
  XCircle,
} from 'lucide-react'
import DateRangeFilter from '@/components/sales/DateRangeFilter'
import { useLanguage } from '@/lib/i18n'
import type {
  AllowedStoreOption,
  AvailableReasonOption,
  DatePresetId,
  FeedbackBanner,
  FocusValue,
} from './types'
import {
  cleanStoreName,
  formatCount,
  getDatePresetRange,
  sortStoreOptions,
} from './utils'

export interface DiscountsFilterBarProps {
  period: string
  startDate: string
  endDate: string
  todayLA: string
  storeId: string
  allowedStores: AllowedStoreOption[]
  storeLocked?: boolean
  focus: FocusValue
  availableReasons: AvailableReasonOption[]
  search: string
  loading: boolean
  feedback?: FeedbackBanner | null
  onDateChange: (period: string, start: string, end: string) => void
  onShiftDate: (deltaDays: number) => void
  onStoreChange: (storeId: string) => void
  onFocusChange: (focus: FocusValue) => void
  onSearchChange: (value: string) => void
  onRefresh: () => void
  onReset: () => void
  onDismissFeedback?: () => void
}

const PRESET_LIST: readonly { id: DatePresetId; labelKey: string }[] = [
  { id: 'yesterday', labelKey: 'descuentos.preset_yesterday' },
  { id: 'today', labelKey: 'descuentos.preset_today' },
  { id: 'last_7', labelKey: 'descuentos.preset_7d' },
  { id: 'month', labelKey: 'descuentos.preset_this_month' },
  { id: 'last_month', labelKey: 'descuentos.preset_last_month' },
]

export default function DiscountsFilterBar({
  period,
  startDate,
  endDate,
  todayLA,
  storeId,
  allowedStores,
  storeLocked = false,
  focus,
  availableReasons,
  search,
  loading,
  feedback,
  onDateChange,
  onShiftDate,
  onStoreChange,
  onFocusChange,
  onSearchChange,
  onRefresh,
  onReset,
  onDismissFeedback,
}: DiscountsFilterBarProps) {
  const { t } = useLanguage()
  const [localSearch, setLocalSearch] = useState(search)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setLocalSearch(search)
  }, [search])

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [])

  const sortedStores = useMemo(() => sortStoreOptions(allowedStores), [allowedStores])
  const isSingleStoreLocked = storeLocked || sortedStores.length === 1

  const activePreset = useMemo<DatePresetId | null>(() => {
    for (const p of PRESET_LIST) {
      const range = getDatePresetRange(p.id, todayLA)
      if (range.startDate === startDate && range.endDate === endDate) {
        return p.id
      }
    }
    return null
  }, [startDate, endDate, todayLA])

  const yesterdayRange = useMemo(() => getDatePresetRange('yesterday', todayLA), [todayLA])
  const hasNonDefaultFilters =
    focus !== 'all' ||
    Boolean(search.trim()) ||
    (!isSingleStoreLocked && storeId !== 'all') ||
    startDate !== yesterdayRange.startDate ||
    endDate !== yesterdayRange.endDate

  const isAtOrAfterToday = endDate >= todayLA

  const handleSearchInput = (val: string) => {
    setLocalSearch(val)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      onSearchChange(val.trim())
    }, 280)
  }

  const clearSearch = () => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    setLocalSearch('')
    onSearchChange('')
  }

  const sortedReasons = useMemo(() => {
    return [...availableReasons]
      .filter((r) => Boolean(r.name))
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }))
  }, [availableReasons])

  const bannerClasses =
    feedback?.tone === 'success'
      ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-200'
      : feedback?.tone === 'error'
        ? 'bg-red-50 dark:bg-red-950/35 border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-200'
        : feedback?.tone === 'warning'
          ? 'bg-amber-50 dark:bg-amber-950/35 border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200'
          : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'

  return (
    <div className="space-y-3 print:hidden">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3">
        {/* Row 1: Core controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
          {/* Store Selector */}
          <div className="lg:col-span-3 min-w-0">
            <label
              htmlFor="desc-store-filter"
              className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5"
            >
              {t('descuentos.filter_store')}
            </label>
            <div className="relative">
              {isSingleStoreLocked ? (
                <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              ) : (
                <Store className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              )}
              <select
                id="desc-store-filter"
                value={isSingleStoreLocked && sortedStores[0] ? sortedStores[0].id : storeId}
                disabled={isSingleStoreLocked}
                onChange={(e) => onStoreChange(e.target.value)}
                className="w-full appearance-none pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-600/25 focus:border-red-600 disabled:bg-slate-50 disabled:dark:bg-slate-900 disabled:text-slate-600 disabled:dark:text-slate-400 disabled:cursor-not-allowed cursor-pointer"
              >
                {!isSingleStoreLocked && (
                  <option value="all">{t('descuentos.all_stores')}</option>
                )}
                {sortedStores.map((st) => (
                  <option key={st.id} value={st.id}>
                    {cleanStoreName(st.name)}
                  </option>
                ))}
              </select>
              {!isSingleStoreLocked && (
                <ChevronDown className="w-4 h-4 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              )}
            </div>
          </div>

          {/* Date Range + Prev/Next */}
          <div className="lg:col-span-4 min-w-0">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
              {t('descuentos.filter_date_range')}
            </label>
            <div className="flex items-center gap-1.5 min-w-0">
              <button
                type="button"
                onClick={() => onShiftDate(-1)}
                title={t('descuentos.prev_day')}
                aria-label={t('descuentos.prev_day')}
                className="shrink-0 p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-red-600 dark:hover:text-red-400 transition-colors cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <div className="flex-1 min-w-0">
                <DateRangeFilter
                  period={period}
                  startDate={startDate}
                  endDate={endDate}
                  maxDays={95}
                  maxDate={todayLA}
                  align="left"
                  fullWidth
                  onChange={onDateChange}
                />
              </div>
              <button
                type="button"
                onClick={() => onShiftDate(1)}
                disabled={isAtOrAfterToday}
                title={t('descuentos.next_day')}
                aria-label={t('descuentos.next_day')}
                className="shrink-0 p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Discount Focus */}
          <div className="lg:col-span-3 min-w-0">
            <label
              htmlFor="desc-focus-filter"
              className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5"
            >
              {t('descuentos.filter_focus')}
            </label>
            <div className="relative">
              <Filter
                className={`w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none ${
                  focus !== 'all' ? 'text-red-600 dark:text-red-400' : 'text-slate-400'
                }`}
              />
              <select
                id="desc-focus-filter"
                value={focus}
                onChange={(e) => onFocusChange(e.target.value)}
                className={`w-full appearance-none pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-600/25 focus:border-red-600 cursor-pointer ${
                  focus !== 'all'
                    ? 'border-red-300 dark:border-red-800 text-red-700 dark:text-red-300'
                    : 'border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100'
                }`}
              >
                <option value="all">{t('descuentos.focus_all')}</option>
                <option value="senior">{t('descuentos.focus_seniors')}</option>
                <option value="employee">{t('descuentos.focus_employee')}</option>
                <option value="first_responder">{t('descuentos.focus_first_responder')}</option>
                {sortedReasons.length > 0 && (
                  <optgroup label={t('descuentos.focus_day_group')}>
                    {sortedReasons.map((r) => (
                      <option key={r.name} value={r.name}>
                        {t('descuentos.focus_prefix')} {r.name} ({formatCount(r.count)})
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <ChevronDown className="w-4 h-4 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          {/* Refresh / Reset */}
          <div className="lg:col-span-2 flex items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              {loading ? (
                <Loader2 className="w-4 h-4 animate-spin text-red-600 dark:text-red-400" />
              ) : (
                <RefreshCw className="w-4 h-4 text-slate-500 dark:text-slate-400" />
              )}
              <span className="truncate">{t('descuentos.refresh')}</span>
            </button>

            {hasNonDefaultFilters && (
              <button
                type="button"
                onClick={onReset}
                title={t('descuentos.reset_filters')}
                aria-label={t('descuentos.reset_filters')}
                className="shrink-0 p-2 rounded-xl bg-white dark:bg-slate-950 hover:bg-red-50 dark:hover:bg-red-950/40 text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 border border-slate-300 dark:border-slate-700 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Row 2: Quick Date Presets + Search */}
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {PRESET_LIST.map((preset) => {
              const isSelected = activePreset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    const range = getDatePresetRange(preset.id, todayLA)
                    onDateChange(preset.id, range.startDate, range.endDate)
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-red-600 text-white border-red-600 shadow-xs'
                      : 'bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {t(preset.labelKey)}
                </button>
              )
            })}
          </div>

          <div className="relative w-full md:w-80">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={localSearch}
              maxLength={80}
              onChange={(e) => handleSearchInput(e.target.value)}
              placeholder={t('descuentos.filter_search')}
              aria-label={t('descuentos.filter_search')}
              className="w-full pl-9 pr-9 py-1.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600/25 focus:border-red-600"
            />
            {localSearch && (
              <button
                type="button"
                onClick={clearSearch}
                title={t('descuentos.search_clear')}
                aria-label={t('descuentos.search_clear')}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Inline Feedback Banner (replaces browser alert()) */}
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border px-4 py-3 text-xs sm:text-sm flex items-start justify-between gap-3 ${bannerClasses}`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {feedback.tone === 'success' && <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />}
            {feedback.tone === 'error' && <XCircle className="w-4 h-4 shrink-0 mt-0.5" />}
            {feedback.tone === 'warning' && <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />}
            {feedback.tone === 'info' && <Info className="w-4 h-4 shrink-0 mt-0.5" />}
            <div className="min-w-0">
              <p className="font-bold leading-snug">{feedback.message}</p>
              {feedback.detail && (
                <p className="text-xs opacity-85 mt-0.5 break-words">{feedback.detail}</p>
              )}
            </div>
          </div>
          {onDismissFeedback && (
            <button
              type="button"
              onClick={onDismissFeedback}
              aria-label={t('descuentos.modal_close')}
              className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
