/**
 * @module components/DuplicateTabBanner
 * @description Banner compacto bilingüe que avisa cuando existen 2 o más pestañas abiertas del mismo módulo
 * en una tableta o PC de Tacos Gavilan, y permite transferir el control a la pestaña visible con 1 toque.
 *
 * @businessRules
 * - Solo se renderiza cuando `!isLeader && hasDuplicateTab` (0 px de altura en operación normal de 1 pestaña).
 * - Todo texto visible usa `useLanguage()` (`orderReadyBoard.duplicate_tab_*`), cumpliendo 100% el protocolo i18n ES/EN.
 *
 * @dataFlow
 * - `useTabLeaderGuard` (`isLeader`, `hasDuplicateTab`, `takeOver`) -> `DuplicateTabBanner` -> UI.
 */

'use client'

import React from 'react'
import { AlertTriangle } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'

interface DuplicateTabBannerProps {
  mode: 'preparador' | 'order_ready_board' | 'delivery_armor'
  isLeader: boolean
  hasDuplicateTab: boolean
  onTakeOver: () => void
  isDark?: boolean
}

export default function DuplicateTabBanner({
  mode,
  isLeader,
  hasDuplicateTab,
  onTakeOver,
  isDark = false
}: DuplicateTabBannerProps) {
  const { t } = useLanguage()

  if (isLeader || !hasDuplicateTab) {
    return null
  }

  const messageKey =
    mode === 'order_ready_board'
      ? 'orderReadyBoard.duplicate_tab_order_ready'
      : mode === 'delivery_armor'
      ? 'orderReadyBoard.duplicate_tab_delivery_armor'
      : 'orderReadyBoard.duplicate_tab_preparador'

  const ctaKey =
    mode === 'order_ready_board'
      ? 'orderReadyBoard.duplicate_tab_take_over_audio'
      : 'orderReadyBoard.duplicate_tab_take_over'

  return (
    <div
      role="status"
      data-duplicate-tab-banner="true"
      onClick={(e) => e.stopPropagation()}
      className={`w-full px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm font-bold border-b z-40 shrink-0 ${
        isDark
          ? 'bg-amber-950/90 border-amber-700/70 text-amber-100'
          : 'bg-amber-100 border-amber-300 text-amber-950'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="leading-snug">{t(messageKey)}</span>
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          onTakeOver()
        }}
        className={`px-3 py-1.5 rounded-lg text-xs font-extrabold whitespace-nowrap transition-colors active:scale-95 ${
          isDark
            ? 'bg-amber-400 hover:bg-amber-300 text-amber-950'
            : 'bg-amber-900 hover:bg-amber-800 text-amber-50'
        }`}
      >
        {t(ctaKey)}
      </button>
    </div>
  )
}
