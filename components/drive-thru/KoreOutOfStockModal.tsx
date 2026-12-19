/**
 * @module components/drive-thru/KoreOutOfStockModal
 * @description Botón y modal "Agotado" (86'd) para la tableta de Drive-Thru de Tacos Gavilan.
 * Permite a la cajera marcar en 1 toque carnes, bebidas o postres agotados por el resto del día laboral
 * (`06:00 AM–05:59 AM PT`), sincronizando al instante con Kore IA vía `dt_kore_out_of_stock`.
 *
 * @businessRules
 * - Auto-reinicio diario a las 6:00 AM PT (al cambiar el `business_date` de California).
 * - Diseño nativo SM TEG (fondo claro, acento rojo corporativo) + `<SurpriseLoader size="sm" />` + 100% bilingüe ES/EN.
 */
'use client'

import { useCallback, useEffect, useState } from 'react'
import { Ban, CheckCircle2, Loader2, X } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'

export interface OutOfStockCatalogItem {
  key: string
  labelEs: string
  labelEn: string
  group: 'meats' | 'drinks' | 'desserts'
}

export const KORE_OUT_OF_STOCK_CATALOG: readonly OutOfStockCatalogItem[] = [
  { key: 'asada', labelEs: 'Carne Asada', labelEn: 'Carne Asada', group: 'meats' },
  { key: 'pastor', labelEs: 'Al Pastor', labelEn: 'Al Pastor', group: 'meats' },
  { key: 'pollo', labelEs: 'Pollo', labelEn: 'Chicken (Pollo)', group: 'meats' },
  { key: 'carnitas', labelEs: 'Carnitas', labelEn: 'Carnitas', group: 'meats' },
  { key: 'chorizo', labelEs: 'Chorizo', labelEn: 'Chorizo', group: 'meats' },
  { key: 'cabeza', labelEs: 'Cabeza', labelEn: 'Cabeza', group: 'meats' },
  { key: 'lengua', labelEs: 'Lengua', labelEn: 'Lengua', group: 'meats' },
  { key: 'buche', labelEs: 'Buche', labelEn: 'Buche', group: 'meats' },
  { key: 'milanesa', labelEs: 'Milanesa', labelEn: 'Milanesa', group: 'meats' },
  { key: 'horchata', labelEs: 'Agua de Horchata', labelEn: 'Horchata', group: 'drinks' },
  { key: 'jamaica', labelEs: 'Agua de Jamaica', labelEn: 'Jamaica', group: 'drinks' },
  { key: 'pina', labelEs: 'Agua de Piña', labelEn: 'Pineapple Agua Fresca', group: 'drinks' },
  { key: 'tamarindo', labelEs: 'Agua de Tamarindo', labelEn: 'Tamarindo', group: 'drinks' },
  { key: 'champurrado', labelEs: 'Champurrado', labelEn: 'Champurrado', group: 'drinks' },
  { key: 'flan', labelEs: 'Flan', labelEn: 'Flan', group: 'desserts' },
  { key: 'cheesecake', labelEs: 'Cheesecake', labelEn: 'Cheesecake', group: 'desserts' },
]

interface Props {
  storeId: number
  compact?: boolean
}

export default function KoreOutOfStockButton({ storeId, compact = false }: Props) {
  const { t, language } = useLanguage()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [soldOutKeys, setSoldOutKeys] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string | null>(null)

  const getAuthHeaders = (): Record<string, string> => {
    const token = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  const fetchList = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/drive-thru/kore/out-of-stock?storeId=${storeId}`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      const keys = new Set<string>(
        Array.isArray(data.items) ? data.items.map((it: { itemKey: string }) => String(it.itemKey)) : []
      )
      setSoldOutKeys(keys)
    } catch (err: any) {
      setError(err?.message || t('drive_thru.oos_error'))
    } finally {
      setLoading(false)
    }
  }, [storeId, t])

  useEffect(() => {
    void fetchList()
  }, [fetchList])

  const handleToggle = async (item: OutOfStockCatalogItem) => {
    const nextSoldOut = !soldOutKeys.has(item.key)
    setBusyKey(item.key)
    setError(null)
    try {
      const res = await fetch('/api/drive-thru/kore/out-of-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          storeId,
          itemKey: item.key,
          labelEs: item.labelEs,
          labelEn: item.labelEn,
          outOfStock: nextSoldOut,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      setSoldOutKeys((prev) => {
        const next = new Set(prev)
        if (nextSoldOut) next.add(item.key)
        else next.delete(item.key)
        return next
      })
    } catch (err: any) {
      setError(err?.message || t('drive_thru.oos_error'))
    } finally {
      setBusyKey(null)
    }
  }

  const count = soldOutKeys.size

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true)
          void fetchList()
        }}
        className={`inline-flex items-center gap-1.5 rounded-xl font-bold border transition-colors cursor-pointer ${
          compact ? 'px-2.5 py-1.5 text-xs' : 'px-3.5 py-2 text-sm'
        } ${
          count > 0
            ? 'bg-red-600 hover:bg-red-700 text-white border-red-600'
            : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
        }`}
      >
        <Ban size={compact ? 14 : 16} />
        <span>{t('drive_thru.oos_btn')}</span>
        {count > 0 && (
          <span className="px-1.5 py-0.5 rounded-full bg-white text-red-600 text-[11px] font-black leading-none">
            {count}
          </span>
        )}
      </button>

      {open && (
        <div className="fixed inset-0 z-[10000] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xl w-full max-w-2xl max-h-[88dvh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900">
                  <Ban size={18} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {t('drive_thru.oos_modal_title')}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {t('drive_thru.oos_modal_subtitle')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-2 rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label={t('common.close')}
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              {error && (
                <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 text-xs font-semibold text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}

              {loading ? (
                <div className="py-6">
                  <SurpriseLoader size="sm" message={t('drive_thru.oos_loading')} />
                </div>
              ) : (
                (['meats', 'drinks', 'desserts'] as const).map((grp) => (
                  <div key={grp} className="space-y-2">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      {t(`drive_thru.oos_group_${grp}`)}
                    </h4>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {KORE_OUT_OF_STOCK_CATALOG.filter((i) => i.group === grp).map((item) => {
                        const isOut = soldOutKeys.has(item.key)
                        const isBusy = busyKey === item.key
                        return (
                          <button
                            key={item.key}
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggle(item)}
                            className={`px-3 py-2.5 rounded-xl border text-left transition-colors flex items-center justify-between gap-2 cursor-pointer disabled:opacity-60 ${
                              isOut
                                ? 'bg-red-50 dark:bg-red-950/40 border-red-400 dark:border-red-700 text-red-800 dark:text-red-200'
                                : 'bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            <span className="text-sm font-bold truncate">
                              {language === 'en' ? item.labelEn : item.labelEs}
                            </span>
                            {isBusy ? (
                              <Loader2 size={15} className="animate-spin shrink-0" />
                            ) : isOut ? (
                              <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-black shrink-0">
                                {t('drive_thru.oos_tag_out')}
                              </span>
                            ) : (
                              <CheckCircle2 size={15} className="text-emerald-600 shrink-0" />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {t('drive_thru.oos_auto_reset_note')}
              </span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="px-4 py-1.5 rounded-xl text-sm font-bold bg-red-600 hover:bg-red-700 text-white cursor-pointer"
              >
                {t('common.done')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
