/**
 * @module components/preparador/ChampurradoTimesModal
 * @description Modal táctil ultra sencillo (diseño Día Warm Ceramic / Noche Comal Graphite) para
 *   que los cocineros o gerentes ajusten directamente en la tableta de Cocina Trasera (Samsung Galaxy
 *   Tab S10 FE) los minutos de cocción por tamaño de tanda de Champurrado:
 *   - `1 BOLSA` (+ 1 Galón de Agua)
 *   - `2 BOLSAS` (+ 2 Galones de Agua)
 *   - `3 BOLSAS` (+ 3 Galones de Agua)
 *
 * @businessRules
 * - Cero teclado en pantalla y cero segundos complicados: únicamente botones grandes `[ − ]` y `[ + ]`
 *   en minutos enteros (`5` a `90 min`) aptos para guantes.
 * - Cero decimales, cero `%` y cero menciones de "vasos".
 * - Persiste los 3 valores por sucursal vía `PUT /api/preparador/bean-timer` (`mode: 'CHAMPURRADO_BATCH_TIMES'`)
 *   sin tocar jamás los tiempos de Frijoles de la Olla ni Frijoles Molidos.
 * - 100% bilingüe ES/EN mediante `useLanguage()`.
 *
 * @dataFlow
 * - `ChampurradoMasterPanel` / `bodega/page.tsx` -> `ChampurradoTimesModal`
 *   -> `onSave({ 1, 2, 3 })` -> `PUT /api/preparador/bean-timer` -> `bean_timer_store_presets` + Supabase Realtime.
 *
 * @notes
 * - Diseñado para caber al 100% sin scroll en Samsung Galaxy Tab S10 FE (`1024×640` y `1152×720`).
 */

'use client'

import React, { useEffect, useState } from 'react'
import { CheckCircle2, Clock, Loader2, Minus, Plus, Save, X } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { useKitchenTapGuard } from '@/lib/kitchen-touch'
import {
  MIN_CHAMPURRADO_TABLET_MINUTES,
  MAX_CHAMPURRADO_TABLET_MINUTES,
} from '@/lib/bean-timer'
import {
  CHAMPURRADO_BAG_OPTIONS,
  type ChampurradoBagBatchOption,
} from '@/lib/champurrado-control'
import { ChampurradoBagSvg } from '@/components/preparador/ChampurradoVisualControl'

export interface ChampurradoTimesModalProps {
  open: boolean
  initialMinutes: Record<ChampurradoBagBatchOption, number>
  onClose: () => void
  onSave: (next: Record<ChampurradoBagBatchOption, number>) => Promise<boolean>
}

function clampMinutes(val: unknown, fallback: number): number {
  const num = Math.round(Number(val))
  if (!Number.isFinite(num)) return fallback
  return Math.max(MIN_CHAMPURRADO_TABLET_MINUTES, Math.min(MAX_CHAMPURRADO_TABLET_MINUTES, num))
}

export default function ChampurradoTimesModal({
  open,
  initialMinutes,
  onClose,
  onSave,
}: ChampurradoTimesModalProps) {
  const { t } = useLanguage()
  const { bindInstantTap } = useKitchenTapGuard()

  const [draft, setDraft] = useState<Record<ChampurradoBagBatchOption, number>>(() => ({
    1: clampMinutes(initialMinutes[1], 15),
    2: clampMinutes(initialMinutes[2], 20),
    3: clampMinutes(initialMinutes[3], 25),
  }))
  const [saving, setSaving] = useState(false)
  const [savedOk, setSavedOk] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setDraft({
      1: clampMinutes(initialMinutes[1], 15),
      2: clampMinutes(initialMinutes[2], 20),
      3: clampMinutes(initialMinutes[3], 25),
    })
    setSaving(false)
    setSavedOk(false)
    setErrorMsg(null)
  }, [open, initialMinutes[1], initialMinutes[2], initialMinutes[3]])

  if (!open) return null

  const stepMinutes = (bags: ChampurradoBagBatchOption, delta: number) => {
    setSavedOk(false)
    setErrorMsg(null)
    setDraft((prev) => ({
      ...prev,
      [bags]: clampMinutes(prev[bags] + delta, prev[bags]),
    }))
  }

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    setErrorMsg(null)
    try {
      const ok = await onSave({
        1: clampMinutes(draft[1], 15),
        2: clampMinutes(draft[2], 20),
        3: clampMinutes(draft[3], 25),
      })
      if (ok) {
        setSavedOk(true)
        setTimeout(() => {
          onClose()
        }, 650)
      } else {
        setErrorMsg(t('champurradoMaestro.timesErrorToast'))
      }
    } catch {
      setErrorMsg(t('champurradoMaestro.timesErrorToast'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[99999] flex items-center justify-center p-3 sm:p-4 bg-black/55 backdrop-blur-[2px]"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-2xl bg-[#FAF8F4] dark:bg-[#181A1F] border-2 border-[#D8D0C2] dark:border-[#2C3038] shadow-2xl overflow-hidden text-[#171614] dark:text-[#F5F2EB] flex flex-col max-h-[94dvh]"
      >
        {/* Cabecera clara estilo Warm Ceramic */}
        <div className="px-4 sm:px-5 py-3 sm:py-3.5 bg-white dark:bg-[#141619] border-b border-[#D8D0C2] dark:border-[#2C3038] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#E8F0FE] dark:bg-[#142442] border border-[#93C5FD] dark:border-[#1D4ED8] text-[#1D4ED8] dark:text-[#93C5FD] flex items-center justify-center shrink-0">
              <Clock className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-lg sm:text-xl font-black uppercase tracking-tight leading-tight truncate">
                {t('champurradoMaestro.timesModalTitle')}
              </h3>
              <p className="text-xs sm:text-sm font-bold text-[#5C574F] dark:text-[#9CA3AF] truncate">
                {t('champurradoMaestro.timesModalSubtitle')}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label={t('champurradoMaestro.timesCancelBtn')}
            className="w-11 h-11 rounded-xl border border-[#D8D0C2] dark:border-[#2C3038] bg-[#FAF8F4] dark:bg-[#23272F] hover:bg-[#EFEAE0] dark:hover:bg-[#2C313B] flex items-center justify-center text-[#5C574F] dark:text-[#D1D5DB] cursor-pointer shrink-0 touch-manipulation"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 3 Filas Gigantes: 1 Bolsa, 2 Bolsas, 3 Bolsas */}
        <div className="p-3.5 sm:p-5 flex flex-col gap-2.5 sm:gap-3 overflow-y-auto">
          {errorMsg && (
            <div className="px-3.5 py-2 rounded-xl bg-[#FDECE8] dark:bg-[#3A1614] border border-[#C8371A] text-[#9A2711] dark:text-[#FCA5A5] text-sm font-black">
              {errorMsg}
            </div>
          )}

          {savedOk && (
            <div className="px-3.5 py-2 rounded-xl bg-[#E6F4EA] dark:bg-[#122E1F] border border-[#15803D] text-[#14532D] dark:text-[#86EFAC] text-sm font-black flex items-center gap-2">
              <CheckCircle2 className="w-5 h-5 shrink-0" />
              <span>{t('champurradoMaestro.timesSavedToast')}</span>
            </div>
          )}

          {CHAMPURRADO_BAG_OPTIONS.map((bags) => {
            const mins = draft[bags]
            const title =
              bags === 1
                ? t('champurradoMaestro.oneBag')
                : t('champurradoMaestro.nBags', { count: bags })
            const waterSub =
              bags === 1
                ? t('champurradoMaestro.timesOneBagWaterSub')
                : t('champurradoMaestro.timesManyBagsWaterSub', { count: bags })

            return (
              <div
                key={`times-row-${bags}`}
                className="rounded-2xl bg-white dark:bg-[#141619] border-2 border-[#D8D0C2] dark:border-[#2C3038] px-3.5 sm:px-4 py-2.5 sm:py-3 flex items-center justify-between gap-3"
              >
                {/* Izquierda: Dibujos de Bolsas + Etiqueta Clara */}
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-[76px] sm:w-[88px] h-12 flex items-center justify-center gap-0.5 shrink-0">
                    {Array.from({ length: bags }).map((_, idx) => (
                      <ChampurradoBagSvg
                        key={`modal-bag-${bags}-${idx}`}
                        className={bags === 3 ? 'h-10 w-auto' : 'h-12 w-auto'}
                      />
                    ))}
                  </div>
                  <div className="min-w-0">
                    <div className="text-lg sm:text-2xl font-black uppercase tracking-tight leading-none text-[#582E17] dark:text-[#FDE68A]">
                      {title}
                    </div>
                    <div className="text-xs sm:text-sm font-extrabold text-[#1D4ED8] dark:text-[#93C5FD] mt-0.5">
                      + {waterSub}
                    </div>
                  </div>
                </div>

                {/* Derecha: Controles gigantes [ - ]  XX min  [ + ] */}
                <div className="flex items-center gap-2 sm:gap-3 shrink-0">
                  <button
                    type="button"
                    disabled={saving || mins <= MIN_CHAMPURRADO_TABLET_MINUTES}
                    aria-label="-1 min"
                    {...bindInstantTap(`champ-time-dec-${bags}`, () => stepMinutes(bags, -1))}
                    className="w-12 h-12 sm:w-14 sm:h-14 rounded-xl bg-[#FAF8F4] hover:bg-[#EFEAE0] dark:bg-[#23272F] dark:hover:bg-[#2C313B] border-2 border-[#D8D0C2] dark:border-[#343944] border-b-[4px] border-b-[#BFB5A3] dark:border-b-[#090A0C] text-[#171614] dark:text-[#F5F2EB] flex items-center justify-center cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-40"
                  >
                    <Minus className="w-6 h-6 stroke-[3]" />
                  </button>

                  <div className="min-w-[86px] sm:min-w-[104px] text-center font-mono font-black text-2xl sm:text-3xl tabular-nums text-[#171614] dark:text-[#F5F2EB] select-none">
                    {t('champurradoMaestro.timesMinWord', { minutes: mins })}
                  </div>

                  <button
                    type="button"
                    disabled={saving || mins >= MAX_CHAMPURRADO_TABLET_MINUTES}
                    aria-label="+1 min"
                    {...bindInstantTap(`champ-time-inc-${bags}`, () => stepMinutes(bags, 1))}
                    className="w-12 h-12 sm:w-14 sm:h-14 rounded-xl bg-[#E8F0FE] hover:bg-[#DBEAFE] dark:bg-[#142442] dark:hover:bg-[#1E3A8A] border-2 border-[#93C5FD] dark:border-[#2563EB] border-b-[4px] border-b-[#2563EB] dark:border-b-[#1D4ED8] text-[#1E3A8A] dark:text-[#BFDBFE] flex items-center justify-center cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-40"
                  >
                    <Plus className="w-6 h-6 stroke-[3]" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {/* Footer de botones grandes */}
        <div className="px-4 sm:px-5 py-3 bg-white dark:bg-[#141619] border-t border-[#D8D0C2] dark:border-[#2C3038] flex items-center justify-end gap-2.5 shrink-0">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-12 px-5 rounded-xl bg-[#FAF8F4] dark:bg-[#23272F] border border-[#D8D0C2] dark:border-[#343944] text-[#5C574F] dark:text-[#D1D5DB] hover:bg-[#EFEAE0] font-black text-sm sm:text-base uppercase cursor-pointer touch-manipulation"
          >
            {t('champurradoMaestro.timesCancelBtn')}
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-12 px-6 rounded-xl bg-[#C8371A] hover:bg-[#A82D15] border border-[#E04F33] border-b-[4px] border-b-[#7F1D1D] text-white font-black text-sm sm:text-base uppercase tracking-wide inline-flex items-center gap-2 cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-5 h-5 animate-spin" /> : <Save className="w-5 h-5" />}
            <span>
              {saving ? t('champurradoMaestro.timesSavingBtn') : t('champurradoMaestro.timesSaveBtn')}
            </span>
          </button>
        </div>
      </div>
    </div>
  )
}
