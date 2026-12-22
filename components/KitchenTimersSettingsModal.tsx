/**
 * @module components/KitchenTimersSettingsModal
 * @description Modal sobrio (diseño nativo SM TEG claro/oscuro) para que el Manager desde su PC
 *   (`/order-ready-board`, `/inventory/preparador` o `/inventory/preparador/bodega` en escritorio)
 *   edite libremente los tiempos de los 3 cronómetros de Cocina Trasera / Bodega de su sucursal (orden físico):
 *   1. Frijoles de la Olla (`FRIJOLES_OLLA`)
 *   2. Frijoles Molidos (`FRIJOLES_MOLIDOS`)
 *   3. Champurrado (`CHAMPURRADO`)
 *
 * @businessRules
 * - Cada sucursal guarda sus propios tiempos en `public.bean_timer_store_presets` vía `PUT /api/preparador/bean-timer`.
 * - Los cambios se propagan en `< 1s` por Supabase Realtime hacia la tableta MESWAO 15.6" de Bodega.
 * - Soporta tanto `storeId` numérico como `storeCode` (ej. `'SLAUSON'`) y adjunta siempre `getTabletNoCacheHeaders()`.
 * - 100% bilingüe ES/EN vía `useLanguage()`.
 */

'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, Clock, Flame, Loader2, Minus, Plus, Save, X } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { ensureFreshTabletAuth, getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'
import {
  BeanPresetKey,
  BeanTimerPresetMap,
  DEFAULT_BEAN_TIMER_PRESETS,
  formatPresetDurationCompact,
  sanitizeBeanPresetMap,
} from '@/lib/bean-timer'

interface KitchenTimersSettingsModalProps {
  open: boolean
  /** ID numérico de tienda o código (ej. `'7'` o `'SLAUSON'`) */
  storeIdentifier: string | number | null | undefined
  storeLabel?: string | null
  initialPresets?: BeanTimerPresetMap | null
  onClose: () => void
  onSaved?: (presets: BeanTimerPresetMap) => void
}

const TIMER_ROWS: Array<{
  key: BeanPresetKey
  labelKey: string
  accentClass: string
  badgeClass: string
  num: string
}> = [
  {
    key: 'FRIJOLES_OLLA',
    labelKey: 'prep.beanTimer.frijolesOlla',
    accentClass: 'border-l-emerald-600',
    badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
    num: '1',
  },
  {
    key: 'FRIJOLES_MOLIDOS',
    labelKey: 'prep.beanTimer.frijolesMolidos',
    accentClass: 'border-l-amber-600',
    badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
    num: '2',
  },
  {
    key: 'CHAMPURRADO',
    labelKey: 'prep.beanTimer.champurrado1Bag',
    accentClass: 'border-l-blue-600',
    badgeClass: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300',
    num: '3·1B',
  },
  {
    key: 'CHAMPURRADO_2',
    labelKey: 'prep.beanTimer.champurrado2Bags',
    accentClass: 'border-l-blue-600',
    badgeClass: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300',
    num: '3·2B',
  },
  {
    key: 'CHAMPURRADO_3',
    labelKey: 'prep.beanTimer.champurrado3Bags',
    accentClass: 'border-l-blue-600',
    badgeClass: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300',
    num: '3·3B',
  },
]

export default function KitchenTimersSettingsModal({
  open,
  storeIdentifier,
  storeLabel,
  initialPresets,
  onClose,
  onSaved,
}: KitchenTimersSettingsModalProps) {
  const { t } = useLanguage()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)

  const [draft, setDraft] = useState<Record<BeanPresetKey, { min: number; sec: number }>>(() => {
    const base = sanitizeBeanPresetMap(initialPresets || DEFAULT_BEAN_TIMER_PRESETS)
    return {
      FRIJOLES_MOLIDOS: { min: Math.floor(base.FRIJOLES_MOLIDOS / 60), sec: base.FRIJOLES_MOLIDOS % 60 },
      FRIJOLES_OLLA: { min: Math.floor(base.FRIJOLES_OLLA / 60), sec: base.FRIJOLES_OLLA % 60 },
      CHAMPURRADO: { min: Math.floor(base.CHAMPURRADO / 60), sec: base.CHAMPURRADO % 60 },
      CHAMPURRADO_2: { min: Math.floor(base.CHAMPURRADO_2 / 60), sec: base.CHAMPURRADO_2 % 60 },
      CHAMPURRADO_3: { min: Math.floor(base.CHAMPURRADO_3 / 60), sec: base.CHAMPURRADO_3 % 60 },
    }
  })

  const applyPresetsToDraft = useCallback((p: BeanTimerPresetMap) => {
    setDraft({
      FRIJOLES_MOLIDOS: { min: Math.floor(p.FRIJOLES_MOLIDOS / 60), sec: p.FRIJOLES_MOLIDOS % 60 },
      FRIJOLES_OLLA: { min: Math.floor(p.FRIJOLES_OLLA / 60), sec: p.FRIJOLES_OLLA % 60 },
      CHAMPURRADO: { min: Math.floor(p.CHAMPURRADO / 60), sec: p.CHAMPURRADO % 60 },
      CHAMPURRADO_2: { min: Math.floor(p.CHAMPURRADO_2 / 60), sec: p.CHAMPURRADO_2 % 60 },
      CHAMPURRADO_3: { min: Math.floor(p.CHAMPURRADO_3 / 60), sec: p.CHAMPURRADO_3 % 60 },
    })
  }, [])

  const fetchWithAuth = useCallback(async (url: string, init: RequestInit = {}) => {
    const run = () =>
      fetch(url, {
        ...init,
        credentials: 'include',
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
        headers: {
          ...(init.headers || {}),
          ...getTabletNoCacheHeaders(),
        },
      })
    let res = await run()
    if (res.status === 401) {
      const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
      if (refreshed) res = await run()
    }
    return res
  }, [])

  useEffect(() => {
    if (!open || !storeIdentifier) return
    setErrorMsg(null)
    setSavedMsg(null)
    if (initialPresets) {
      applyPresetsToDraft(sanitizeBeanPresetMap(initialPresets))
    }

    let cancelled = false
    const loadCurrent = async () => {
      setLoading(true)
      try {
        const res = await fetchWithAuth(
          `/api/preparador/bean-timer?storeId=${encodeURIComponent(String(storeIdentifier))}&_t=${Date.now()}`
        )
        if (!res.ok || cancelled) return
        const json = await res.json()
        if (!cancelled && json?.presets) {
          applyPresetsToDraft(sanitizeBeanPresetMap(json.presets))
        }
      } catch {
        // Mantiene valores iniciales si falla la red
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void loadCurrent()
    return () => {
      cancelled = true
    }
  }, [open, storeIdentifier, initialPresets, applyPresetsToDraft, fetchWithAuth])

  if (!open) return null

  const adjustMinutes = (key: BeanPresetKey, delta: number) => {
    setDraft((prev) => {
      const cur = prev[key]
      const nextMin = Math.min(720, Math.max(0, cur.min + delta))
      return { ...prev, [key]: { ...cur, min: nextMin } }
    })
  }

  const handleSave = async () => {
    if (!storeIdentifier || saving) return
    setErrorMsg(null)
    setSavedMsg(null)

    const payload = {
      storeId: String(storeIdentifier),
      FRIJOLES_MOLIDOS: Math.max(10, Math.round(draft.FRIJOLES_MOLIDOS.min) * 60 + Math.round(draft.FRIJOLES_MOLIDOS.sec)),
      FRIJOLES_OLLA: Math.max(10, Math.round(draft.FRIJOLES_OLLA.min) * 60 + Math.round(draft.FRIJOLES_OLLA.sec)),
      CHAMPURRADO: Math.max(10, Math.round(draft.CHAMPURRADO.min) * 60 + Math.round(draft.CHAMPURRADO.sec)),
      CHAMPURRADO_2: Math.max(10, Math.round(draft.CHAMPURRADO_2.min) * 60 + Math.round(draft.CHAMPURRADO_2.sec)),
      CHAMPURRADO_3: Math.max(10, Math.round(draft.CHAMPURRADO_3.min) * 60 + Math.round(draft.CHAMPURRADO_3.sec)),
    }

    setSaving(true)
    try {
      const res = await fetchWithAuth('/api/preparador/bean-timer', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json?.presets) {
        setErrorMsg(json?.error || t('prep.beanTimer.adminErrorToast'))
        return
      }
      const nextPresets = sanitizeBeanPresetMap(json.presets)
      applyPresetsToDraft(nextPresets)
      setSavedMsg(t('prep.beanTimer.adminSavedToast'))
      onSaved?.(nextPresets)
      setTimeout(() => {
        onClose()
      }, 900)
    } catch {
      setErrorMsg(t('prep.beanTimer.adminErrorToast'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden text-slate-900 dark:text-slate-100"
      >
        {/* Cabecera limpia estilo SM TEG */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/60 shrink-0">
              <Clock className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base sm:text-lg font-bold leading-tight truncate">
                {t('prep.beanTimer.adminModalTitle')}
              </h3>
              {storeLabel && (
                <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 truncate mt-0.5">
                  {t('prep.beanTimer.storeScopeBadge')}: {storeLabel}
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={t('prep.beanTimer.closeBtn')}
            className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Contenido */}
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            {t('prep.beanTimer.adminModalDesc')}
          </p>

          {loading && (
            <SurpriseLoader size="sm" className="min-h-[140px] py-3" />
          )}

          {errorMsg && (
            <div className="px-3.5 py-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold">
              {errorMsg}
            </div>
          )}

          {savedMsg && (
            <div className="px-3.5 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{savedMsg}</span>
            </div>
          )}

          <div className="space-y-3">
            {TIMER_ROWS.map((row) => {
              const cur = draft[row.key]
              const totalSec = Math.max(10, Math.round(cur.min) * 60 + Math.round(cur.sec))
              return (
                <div
                  key={row.key}
                  className={`rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 border-l-4 ${row.accentClass} p-3.5`}
                >
                  <div className="flex items-center justify-between gap-2 mb-2.5">
                    <div className="flex items-center gap-2">
                      <span className={`px-2 py-0.5 rounded-md text-[11px] font-black ${row.badgeClass}`}>
                        #{row.num}
                      </span>
                      <Flame className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                      <span className="font-bold text-sm text-slate-900 dark:text-white">
                        {t(row.labelKey)}
                      </span>
                    </div>
                    <span className="font-mono text-sm font-black tabular-nums text-slate-700 dark:text-slate-200">
                      {formatPresetDurationCompact(totalSec)}
                    </span>
                  </div>

                  <div className="grid grid-cols-12 gap-2 items-end">
                    <div className="col-span-7 flex items-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => adjustMinutes(row.key, -1)}
                        className="h-10 w-10 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center text-slate-700 dark:text-slate-200 cursor-pointer shrink-0"
                        aria-label="-1 min"
                      >
                        <Minus className="w-4 h-4" />
                      </button>
                      <label className="flex-1 flex flex-col gap-1 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                        <span>{t('prep.beanTimer.adminMinInput')}</span>
                        <input
                          type="number"
                          min={0}
                          max={720}
                          value={cur.min}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              [row.key]: {
                                ...prev[row.key],
                                min: Math.min(720, Math.max(0, Number(e.target.value) || 0)),
                              },
                            }))
                          }
                          className="w-full h-10 px-3 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-mono font-black text-base text-center"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => adjustMinutes(row.key, 1)}
                        className="h-10 w-10 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center text-slate-700 dark:text-slate-200 cursor-pointer shrink-0"
                        aria-label="+1 min"
                      >
                        <Plus className="w-4 h-4" />
                      </button>
                    </div>

                    <label className="col-span-5 flex flex-col gap-1 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                      <span>{t('prep.beanTimer.adminSecInput')}</span>
                      <input
                        type="number"
                        min={0}
                        max={59}
                        value={cur.sec}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            [row.key]: {
                              ...prev[row.key],
                              sec: Math.min(59, Math.max(0, Number(e.target.value) || 0)),
                            },
                          }))
                        }
                        className="w-full h-10 px-3 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-mono font-black text-base text-center"
                      />
                    </label>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        {/* Footer de acciones */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="h-10 px-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-bold cursor-pointer"
          >
            {t('prep.beanTimer.closeBtn')}
          </button>
          <button
            type="button"
            disabled={saving || !storeIdentifier}
            onClick={() => void handleSave()}
            className="h-10 px-5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            <span>{saving ? t('prep.beanTimer.adminSaving') : t('prep.beanTimer.adminSaveBtn')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
