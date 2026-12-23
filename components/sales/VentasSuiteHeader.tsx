/**
 * @module components/sales/VentasSuiteHeader
 * @description Shared Gavilán Heritage 1992 editorial header and unified suite navigation tabs
 *   (`En Vivo` · `Reportes` · `Historial`) for `/ventas`, `/ventas/reportes`, and `/ventas/historial`.
 * @businessRules
 * - Official brand name is strictly `Tacos Gavilan` (`Est. 1992`), using the real `/logo.png` asset.
 * - Keeps consistent Heritage 1992 pigment hierarchy: warm ivory `#FAF8F4`, crisp white `#FFFFFF`,
 *   stone border `#E7E2D8`, charcoal ink `#1C1917`, Crimson Gavilán `#B91C1C`, and Maize Gold `#C98A1A`.
 * - Fully bilingual (`ES` / `EN`) via `useLanguage()` (`sales.suite.*`).
 * - Full Dark Mode compatibility (`dark:bg-[#141210]`, `dark:bg-stone-900`, `dark:border-stone-800`).
 * @dataFlow
 * - Props (`activeTab`, `title`, `subtitle`, `statusBadge`, `actions`, `titleAddon`) -> Sticky-friendly header bar -> Router navigation between the 3 Ventas suite pages.
 * @notes
 * - [2026-12-23] Created as part of the approved Proposal 3 (Gavilán Heritage 1992) redesign of the Ventas module.
 */
'use client'

import React from 'react'
import { useRouter } from 'next/navigation'
import { useLanguage } from '@/lib/i18n'

export type VentasSuiteTab = 'live' | 'reportes' | 'historial'

interface VentasSuiteHeaderProps {
    activeTab: VentasSuiteTab
    title: string
    subtitle?: string
    /** Compact status element next to the brand eyebrow (e.g. Live pulse + updated time) */
    statusSlot?: React.ReactNode
    /** Optional small control right beside the title (e.g. Lightning Mode Info button) */
    titleAddon?: React.ReactNode
    /** Action buttons rendered to the right of the unified tab switcher */
    actions?: React.ReactNode
}

export default function VentasSuiteHeader({
    activeTab,
    title,
    subtitle,
    statusSlot,
    titleAddon,
    actions,
}: VentasSuiteHeaderProps) {
    const router = useRouter()
    const { t } = useLanguage()

    const tabs: { id: VentasSuiteTab; label: string; href: string }[] = [
        { id: 'live', label: t('sales.suite.tab_live'), href: '/ventas' },
        { id: 'reportes', label: t('sales.suite.tab_reports'), href: '/ventas/reportes' },
        { id: 'historial', label: t('sales.suite.tab_history'), href: '/ventas/historial' },
    ]

    return (
        <header className="relative overflow-hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs">
            {/* Signature Heritage 1992 top stripe (Crimson Gavilán -> Maize Gold -> Crimson Gavilán) */}
            <div
                aria-hidden="true"
                className="h-1 w-full bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
            />

            <div className="px-4 py-3.5 sm:px-5 sm:py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3.5">
                {/* Brand Mark + Title */}
                <div className="flex items-center gap-3.5 min-w-0">
                    <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-2xl bg-white border-2 border-[#B91C1C] p-1 shadow-xs shrink-0 flex items-center justify-center">
                        <img
                            src="/logo.png"
                            alt="Tacos Gavilan"
                            className="w-full h-full object-contain"
                        />
                    </div>
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                            <span className="text-[10px] sm:text-[11px] font-black uppercase tracking-[0.18em] text-[#B91C1C] dark:text-red-400">
                                {t('sales.suite.brand_eyebrow')}
                            </span>
                            {statusSlot}
                        </div>
                        <div className="flex items-center gap-2 mt-0.5 min-w-0">
                            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#1C1917] dark:text-stone-100 truncate">
                                {title}
                            </h1>
                            {titleAddon}
                        </div>
                        {subtitle && (
                            <p className="text-xs sm:text-sm text-stone-500 dark:text-stone-400 truncate mt-0.5">
                                {subtitle}
                            </p>
                        )}
                    </div>
                </div>

                {/* Unified Suite Tabs + Page Actions */}
                <div className="flex flex-wrap items-center justify-between lg:justify-end gap-2.5 shrink-0 print:hidden">
                    <nav
                        aria-label="Ventas Suite"
                        className="inline-flex items-center rounded-xl p-1 bg-[#F2EDE4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800"
                    >
                        {tabs.map((tab) => {
                            const isActive = activeTab === tab.id
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    onClick={() => {
                                        if (!isActive) router.push(tab.href)
                                    }}
                                    aria-current={isActive ? 'page' : undefined}
                                    className={`px-3 sm:px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                                        isActive
                                            ? 'bg-[#B91C1C] text-white shadow-xs'
                                            : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100 hover:bg-white/60 dark:hover:bg-stone-800/60'
                                    }`}
                                >
                                    {tab.label}
                                </button>
                            )
                        })}
                    </nav>

                    {actions && (
                        <div className="flex flex-wrap items-center gap-2">
                            {actions}
                        </div>
                    )}
                </div>
            </div>
        </header>
    )
}
