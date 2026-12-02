'use client'

/**
 * @module components/food-cost/FoodCostNavigationTabs
 * @description Pestañas superiores unificadas para el ecosistema Food Cost de Tacos Gavilan.
 *   Conecta Visión General (`/admin/food-cost`), Rendimiento de Carnes (`/admin/food-cost/meats`),
 *   Márgenes por Platillo (`/inventory/costs`), Varianza AvT (`/admin/food-cost/varianza`)
 *   y Reporte Teórico vs. Físico (`/admin/food-cost/teorico-vs-fisico`).
 *
 * @businessRules
 * - 100% bilingüe (`ES` / `EN`) mediante `useLanguage()` (`lib/i18n.tsx`).
 * - Oculta la pestaña `Reporte Teórico vs. Físico` a roles fuera de `ALLOWED_TVF_ROLES` (ej. `asistente`,
 *   `assistant`, `shift_leader`) para impedir rebotes a `/inicio` y mantener coherencia con el RBAC del backend.
 * - Preserva de forma limpia y canónica los parámetros de contexto (`storeId`, `startDate`, `endDate`, `period`)
 *   entre las 5 pestañas sin duplicar `store`/`storeId` ni arrastrar valores `'all'` o fechas inválidas.
 *
 * @dataFlow
 * - `usePathname()` + `useAuth()` + `preserveParams` / `window.location.search` -> `<Link>` con query string canónico.
 *
 * @notes
 * - [2026-11-23] Migrado a `t('food_cost.nav_*')` y preservación segura de filtros sin requerir `<Suspense>` forzado.
 * - [2026-12-02] Oleada 0 Seguridad RBAC & UX: oculta la pestaña TVF a roles no autorizados (`asistente`, etc.)
 *   usando `ALLOWED_TVF_ROLES` (`lib/inventory/tvf-access-scope.ts`) y normaliza `store`/`store_id`/`storeId`
 *   al parámetro canónico `storeId` junto con `startDate`/`endDate`/`period` vía `buildFoodCostNavQuery`.
 */

import React, { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { TrendingUp, Scale, UtensilsCrossed } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { useAuth } from '@/components/ProtectedRoute'
import { ALLOWED_TVF_ROLES } from '@/lib/inventory/tvf-access-scope'

export interface FoodCostNavigationTabsProps {
    preserveParams?: {
        startDate?: string
        endDate?: string
        period?: string
        store?: string
        storeId?: string
    }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function normalizeNavStoreParam(raw?: string | null): string {
    const clean = String(raw ?? '').trim()
    if (!clean || clean.toLowerCase() === 'all') return ''
    return clean
}

export function canRoleAccessTvfTab(role?: string | null): boolean {
    const norm = String(role || '').trim().toLowerCase()
    if (!norm) return false
    return ALLOWED_TVF_ROLES.includes(norm)
}

export function buildFoodCostNavQuery(
    preserveParams?: FoodCostNavigationTabsProps['preserveParams'],
    currentSearch?: string
): string {
    const existing = new URLSearchParams(currentSearch || '')
    const out = new URLSearchParams()

    const hasExplicitStore =
        preserveParams !== undefined &&
        ('storeId' in preserveParams || 'store' in preserveParams)
    const rawStore = hasExplicitStore
        ? (preserveParams?.storeId ?? preserveParams?.store)
        : (existing.get('storeId') || existing.get('store') || existing.get('store_id'))
    const canonicalStoreId = normalizeNavStoreParam(rawStore)
    if (canonicalStoreId) {
        out.set('storeId', canonicalStoreId)
    }

    const hasExplicitStart = preserveParams !== undefined && 'startDate' in preserveParams
    const rawStart = String(
        hasExplicitStart
            ? (preserveParams?.startDate ?? '')
            : (existing.get('startDate') || existing.get('start_date') || '')
    ).trim()
    if (ISO_DATE_RE.test(rawStart)) {
        out.set('startDate', rawStart)
    }

    const hasExplicitEnd = preserveParams !== undefined && 'endDate' in preserveParams
    const rawEnd = String(
        hasExplicitEnd
            ? (preserveParams?.endDate ?? '')
            : (existing.get('endDate') || existing.get('end_date') || '')
    ).trim()
    if (ISO_DATE_RE.test(rawEnd)) {
        out.set('endDate', rawEnd)
    }

    const hasExplicitPeriod = preserveParams !== undefined && 'period' in preserveParams
    const rawPeriod = String(
        hasExplicitPeriod ? (preserveParams?.period ?? '') : (existing.get('period') || '')
    ).trim()
    if (rawPeriod) {
        out.set('period', rawPeriod)
    }

    const qs = out.toString()
    return qs ? `?${qs}` : ''
}

export default function FoodCostNavigationTabs({ preserveParams }: FoodCostNavigationTabsProps = {}) {
    const pathname = usePathname()
    const { t } = useLanguage()
    const { user } = useAuth()
    const [browserSearch, setBrowserSearch] = useState('')

    useEffect(() => {
        if (typeof window === 'undefined') return
        const syncSearch = () => setBrowserSearch(window.location.search || '')
        syncSearch()
        window.addEventListener('popstate', syncSearch)
        return () => window.removeEventListener('popstate', syncSearch)
    }, [pathname])

    const suffix = buildFoodCostNavQuery(preserveParams, browserSearch)
    const showTvfTab = canRoleAccessTvfTab(user?.role)

    const allTabs = [
        {
            id: 'overview',
            label: t('food_cost.nav_overview'),
            path: '/admin/food-cost',
            icon: <TrendingUp size={16} />,
            exactMatch: true
        },
        {
            id: 'meats',
            label: t('food_cost.nav_meats'),
            path: '/admin/food-cost/meats',
            icon: <Scale size={16} />,
            exactMatch: false
        },
        {
            id: 'margins',
            label: t('food_cost.nav_margins'),
            path: '/inventory/costs',
            icon: <UtensilsCrossed size={16} />,
            exactMatch: false
        },
        {
            id: 'varianza',
            label: t('food_cost.nav_variance'),
            path: '/admin/food-cost/varianza',
            icon: <Scale size={16} />,
            exactMatch: false
        },
        {
            id: 'tvf',
            label: t('food_cost.nav_tvf'),
            path: '/admin/food-cost/teorico-vs-fisico',
            icon: <Scale size={16} />,
            exactMatch: false
        }
    ]

    const tabs = showTvfTab ? allTabs : allTabs.filter((tab) => tab.id !== 'tvf')

    return (
        <div className="flex items-center gap-1.5 p-1.5 bg-slate-100 dark:bg-slate-800/80 rounded-xl border border-slate-200 dark:border-slate-700/60 mb-6 shadow-sm overflow-x-auto">
            {tabs.map(tab => {
                const isActive = tab.exactMatch
                    ? pathname === tab.path || (
                        pathname.startsWith('/admin/food-cost/') &&
                        !pathname.startsWith('/admin/food-cost/meats') &&
                        !pathname.startsWith('/admin/food-cost/varianza') &&
                        !pathname.startsWith('/admin/food-cost/teorico-vs-fisico')
                    )
                    : pathname.startsWith(tab.path)

                return (
                    <Link
                        key={tab.id}
                        href={`${tab.path}${suffix}`}
                        className={`flex items-center gap-2 px-4 py-2 text-xs md:text-sm font-bold rounded-lg transition-all duration-200 whitespace-nowrap ${
                            isActive
                                ? 'bg-white dark:bg-slate-900 text-amber-600 dark:text-amber-400 shadow-md border border-amber-500/20 ring-2 ring-amber-500/20'
                                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-slate-700/50'
                        }`}
                    >
                        {tab.icon}
                        <span>{tab.label}</span>
                    </Link>
                )
            })}
        </div>
    )
}
