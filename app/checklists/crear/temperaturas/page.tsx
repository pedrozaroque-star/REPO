'use client'

/**
 * @module app/checklists/crear/temperaturas/page
 * @description Página principal de la Bitácora de Temperaturas de Tacos Gavilan con 2 pestañas unificadas:
 *              `Captura` (`TemperatureLogForm`) y `Hoja Semanal` (`WeeklyTempLogView` imprimible en Letter Landscape).
 * @businessRules
 * - Soporta navegación directa por query string (`?view=weekly&store=<id>&date=<YYYY-MM-DD>`).
 * - Filtra sucursales permitidas para asistentes (`store_scope`), muestra nombres limpios sin `#` y ordena A–Z.
 * - Comparte plantilla `temperaturas_v1` y catálogo de sucursales entre ambas vistas sin re-consultar innecesariamente.
 * - Respeta identidad Gavilán Heritage 1992 y usa `<SurpriseLoader />` durante cargas de datos.
 * @dataFlow
 * - `useDynamicChecklist('temperaturas_v1')` + `stores` -> `<TemperatureLogForm />` / `<WeeklyTempLogView />`.
 * @notes
 * - [2026-12-29] Reescrita para montar el nuevo `TemperatureLogForm` y la `WeeklyTempLogView` dentro de `<Suspense>`.
 */

import React, { Suspense, useCallback, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { ChevronLeft } from 'lucide-react'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import { getSupabaseClient } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { useDynamicChecklist } from '@/hooks/useDynamicChecklist'
import SurpriseLoader from '@/components/SurpriseLoader'
import TemperatureLogForm, { type TempStoreOption } from '@/components/checklists/TemperatureLogForm'
import WeeklyTempLogView from '@/components/checklists/WeeklyTempLogView'

type TempTab = 'capture' | 'weekly'

const filterAndAutoSelectStores = (
    loaded: TempStoreOption[],
    user: any
): { list: TempStoreOption[]; defaultStoreId: string } => {
    const role = String(user?.role || '').toLowerCase().trim()
    const rawScope = user?.store_scope
    const normalizedScope = new Set<string>()
    if (Array.isArray(rawScope)) {
        for (const v of rawScope) {
            const raw = String(v || '').trim().toLowerCase()
            if (raw) normalizedScope.add(raw)
            const stripped = formatStoreDisplayName(String(v || '')).trim().toLowerCase()
            if (stripped) normalizedScope.add(stripped)
        }
    }

    const matchesScope = (s: TempStoreOption) => {
        const code = String(s.code || '').trim().toLowerCase()
        const name = String(s.name || '').trim().toLowerCase()
        const clean = formatStoreDisplayName(s.name).trim().toLowerCase()
        return (
            normalizedScope.has(code) ||
            normalizedScope.has(name) ||
            normalizedScope.has(clean) ||
            normalizedScope.has(String(s.id))
        )
    }

    let list = loaded
    if ((role === 'asistente' || role === 'assistant') && normalizedScope.size > 0) {
        const filtered = loaded.filter(matchesScope)
        if (filtered.length > 0) list = filtered
    }

    let defaultStoreId = ''
    if (list.length === 1) {
        defaultStoreId = String(list[0].id)
    } else if (normalizedScope.size > 0) {
        const scopeMatches = list.filter(matchesScope)
        if (scopeMatches.length === 1) defaultStoreId = String(scopeMatches[0].id)
    }
    if (!defaultStoreId && user?.store_id !== null && user?.store_id !== undefined && String(user.store_id) !== '') {
        const match = list.find(s => String(s.id) === String(user.store_id))
        if (match) defaultStoreId = String(match.id)
    }

    return { list, defaultStoreId }
}

function TemperaturasPageContent() {
    const router = useRouter()
    const searchParams = useSearchParams()
    const { user } = useAuth()
    const { t } = useLanguage()

    const initialView = searchParams?.get('view') === 'weekly' ? 'weekly' : 'capture'
    const paramStore = searchParams?.get('store') || ''
    const paramDate = searchParams?.get('date') || ''

    const [activeTab, setActiveTab] = useState<TempTab>(initialView)
    const [stores, setStores] = useState<TempStoreOption[]>([])
    const [storesLoading, setStoresLoading] = useState<boolean>(true)
    const [selectedStoreId, setSelectedStoreId] = useState<string>(paramStore)
    const [weeklyAnchorDate, setWeeklyAnchorDate] = useState<string | undefined>(paramDate || undefined)

    const { data: template, loading: templateLoading, error: templateError, isCached, refresh } =
        useDynamicChecklist('temperaturas_v1')

    useEffect(() => {
        if (!user) return
        let cancelled = false
        const fetchStores = async () => {
            setStoresLoading(true)
            try {
                const supabase = await getSupabaseClient()
                const { data, error } = await supabase
                    .from('stores')
                    .select('id, name, code')
                    .order('name', { ascending: true })
                if (error) throw error
                if (cancelled) return

                const sorted = sortStoresAlphabetically(
                    ((data as any[]) || []).map(s => ({
                        id: String(s.id),
                        name: s.name,
                        code: s.code,
                    })),
                    s => s.name
                )
                const { list, defaultStoreId } = filterAndAutoSelectStores(sorted, user)
                setStores(list)
                setSelectedStoreId(prev => {
                    if (prev && list.some(s => String(s.id) === String(prev))) return prev
                    return defaultStoreId
                })
            } catch (err) {
                if (!cancelled) console.error('[TemperaturasPage] Error loading stores:', err)
            } finally {
                if (!cancelled) setStoresLoading(false)
            }
        }
        fetchStores()
        return () => {
            cancelled = true
        }
    }, [user])

    const handleTabChange = useCallback((nextTab: TempTab) => {
        setActiveTab(nextTab)
        if (typeof window !== 'undefined') {
            window.scrollTo({ top: 0, behavior: 'smooth' })
        }
    }, [])

    const handleSwitchToWeekly = useCallback((dateISO?: string, storeId?: string) => {
        if (storeId) setSelectedStoreId(storeId)
        if (dateISO) setWeeklyAnchorDate(dateISO)
        setActiveTab('weekly')
        if (typeof window !== 'undefined') {
            window.scrollTo({ top: 0, behavior: 'smooth' })
        }
    }, [])

    const tabSwitcher = (
        <nav
            aria-label={t('temperatures.title')}
            className="inline-flex items-center rounded-xl p-1 bg-[#F2EDE4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800"
        >
            <button
                type="button"
                onClick={() => handleTabChange('capture')}
                aria-current={activeTab === 'capture' ? 'page' : undefined}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                    activeTab === 'capture'
                        ? 'bg-[#B91C1C] text-white shadow-xs'
                        : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100 hover:bg-white/60 dark:hover:bg-stone-800/60'
                }`}
            >
                {t('temperatures.tab_capture')}
            </button>
            <button
                type="button"
                onClick={() => handleTabChange('weekly')}
                aria-current={activeTab === 'weekly' ? 'page' : undefined}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                    activeTab === 'weekly'
                        ? 'bg-[#B91C1C] text-white shadow-xs'
                        : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100 hover:bg-white/60 dark:hover:bg-stone-800/60'
                }`}
            >
                {t('temperatures.tab_weekly')}
            </button>
        </nav>
    )

    if (!user) return null
    if (templateLoading && !template) {
        return <SurpriseLoader fullScreen message={t('temperatures.loading_template')} />
    }

    return (
        <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] print:bg-white -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
            {activeTab === 'capture' ? (
                <TemperatureLogForm
                    mode="create"
                    template={template}
                    templateLoading={templateLoading}
                    templateError={templateError}
                    isCached={isCached}
                    onRetryTemplate={refresh}
                    stores={stores}
                    selectedStoreId={selectedStoreId}
                    onStoreChange={setSelectedStoreId}
                    onSwitchToWeekly={handleSwitchToWeekly}
                    headerTabs={tabSwitcher}
                    onBack={() => router.back()}
                />
            ) : (
                <div className="max-w-7xl mx-auto space-y-4 pb-16 print:max-w-none print:pb-0">
                    {/* Heritage 1992 Header (hidden when printing — WeeklyTempLogView prints official header) */}
                    <header className="print:hidden relative overflow-hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs">
                        <div
                            aria-hidden="true"
                            className="h-1 w-full bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                        />
                        <div className="px-3.5 py-3 sm:px-5 sm:py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                            <div className="flex items-center gap-3 min-w-0">
                                <button
                                    type="button"
                                    onClick={() => router.back()}
                                    aria-label={t('temperatures.back')}
                                    className="w-9 h-9 rounded-xl border border-[#E7E2D8] dark:border-stone-700 bg-[#FAF8F4] dark:bg-stone-950 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center justify-center text-stone-700 dark:text-stone-200 shrink-0 transition-colors cursor-pointer"
                                >
                                    <ChevronLeft size={19} />
                                </button>
                                <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-white border-2 border-[#B91C1C] p-1 shadow-xs shrink-0 flex items-center justify-center">
                                    <img
                                        src="/logo.png"
                                        alt="Tacos Gavilan"
                                        className="w-full h-full object-contain"
                                    />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <span className="text-[10px] font-black uppercase tracking-[0.16em] text-[#B91C1C] dark:text-red-400">
                                        {t('temperatures.brand_eyebrow')}
                                    </span>
                                    <h1 className="text-lg sm:text-xl font-bold tracking-tight text-[#1C1917] dark:text-stone-100 truncate">
                                        {t('temperatures.weekly_title')}
                                    </h1>
                                    <p className="text-[11px] sm:text-xs text-stone-500 dark:text-stone-400 truncate">
                                        {t('temperatures.weekly_subtitle')}
                                    </p>
                                </div>
                            </div>
                            <div className="shrink-0">{tabSwitcher}</div>
                        </div>
                    </header>

                    {storesLoading && stores.length === 0 ? (
                        <div className="py-12">
                            <SurpriseLoader size="sm" message={t('temperatures.loading_weekly')} />
                        </div>
                    ) : (
                        <WeeklyTempLogView
                            sections={template?.sections || []}
                            stores={stores}
                            selectedStoreId={selectedStoreId}
                            onStoreChange={setSelectedStoreId}
                            initialDateISO={weeklyAnchorDate}
                            onSwitchToCapture={() => handleTabChange('capture')}
                        />
                    )}
                </div>
            )}
        </div>
    )
}

function TemperaturasFallback() {
    const { t } = useLanguage()
    return <SurpriseLoader fullScreen message={t('temperatures.loading_template')} />
}

export default function TemperaturasPage() {
    return (
        <ProtectedRoute>
            <Suspense fallback={<TemperaturasFallback />}>
                <TemperaturasPageContent />
            </Suspense>
        </ProtectedRoute>
    )
}
