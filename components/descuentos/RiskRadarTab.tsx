/**
 * @module components/descuentos/RiskRadarTab
 * @description Pestaña en línea del Radar de Riesgos de 15 Días (C.O.R.E.) para la Auditoría de Descuentos de Tacos Gavilan.
 *              Reemplaza el antiguo modal bloqueante al cargar la página por tarjetas limpias y accionables.
 *
 * @businessRules
 * - Nunca se abre un modal automático que bloquee el tablero al entrar a `/admin/auditoria-descuentos`.
 * - Clasificación visual por severidad: `HIGH` (`border-l-red-600`), `MEDIUM` (`border-l-amber-500`), `WATCH` (`border-l-slate-400`).
 * - Muestra los 4 rubros de desglose (`First Responder`, `Employee`, `Senior`, `Comp/Manual`) con etiquetas bilingües i18n
 *   (cero etiquetas hardcodeadas `Policía:/Staff:/Senior:`).
 * - Nombres de sucursal siempre limpios (sin prefijos `#`) vía `cleanStoreName`.
 * - Moneda estrictamente en `USD` (`tabular-nums`) y fechas `MM/DD/YYYY`.
 *
 * @dataFlow
 * - Datos obtenidos desde `/api/discounts/audit?mode=radar` en el orquestador (`page.tsx`).
 * - El botón "Ver Cajero(a)" dispara `onViewCashier(entry)` y el botón de metodología abre `CoreGuideDrawer`.
 *
 * @notes
 * - Usa `<SurpriseLoader size="sm" message={t('descuentos.loading_radar')} />` durante la carga.
 */

'use client'

import React from 'react'
import {
    AlertTriangle,
    BookOpen,
    Eye,
    ShieldAlert,
    ShieldCheck,
    Store,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { SurpriseLoader } from '@/components/SurpriseLoader'
import type { RiskRadarEntry } from './types'
import { cleanStoreName, formatUsDate, formatUsd } from './utils'

export interface RiskRadarTabProps {
    entries: RiskRadarEntry[]
    endDate: string
    days: number
    loading?: boolean
    error?: string | null
    onRetry?: () => void
    onViewCashier: (entry: RiskRadarEntry) => void
    onOpenGuide: () => void
}

function safeFinite(n: number | null | undefined): number {
    return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function computeWindowStart(endDate: string, days: number): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(endDate || '').trim())
    if (!m) return endDate
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    dt.setUTCDate(dt.getUTCDate() - Math.max(0, days - 1))
    const y = dt.getUTCFullYear()
    const mo = String(dt.getUTCMonth() + 1).padStart(2, '0')
    const da = String(dt.getUTCDate()).padStart(2, '0')
    return `${y}-${mo}-${da}`
}

export function RiskRadarTab({
    entries,
    endDate,
    days,
    loading = false,
    error = null,
    onRetry,
    onViewCashier,
    onOpenGuide,
}: RiskRadarTabProps) {
    const { t } = useLanguage()

    const startDate = computeWindowStart(endDate, days)
    const topAmount = entries.reduce((max, e) => Math.max(max, safeFinite(e.totalAmount)), 0)

    return (
        <div className="space-y-4">
            {/* Encabezado nativo SM TEG */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-wrap items-start justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                    <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 shrink-0">
                        <ShieldAlert className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                        <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">
                            {t('descuentos.radar_title')}
                        </h2>
                        <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                            {t('descuentos.radar_subtitle')}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 mt-2.5">
                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                {formatUsDate(startDate)} – {formatUsDate(endDate)}
                            </span>
                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 tabular-nums">
                                {t('descuentos.radar_total_flagged')}: {entries.length}
                            </span>
                            {entries.length > 0 && (
                                <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60 font-mono tabular-nums">
                                    {t('descuentos.radar_top_amount')}: {formatUsd(topAmount)}
                                </span>
                            )}
                        </div>
                    </div>
                </div>

                <button
                    type="button"
                    onClick={onOpenGuide}
                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-red-300 dark:hover:border-red-800 transition-colors cursor-pointer shrink-0"
                >
                    <BookOpen className="w-4 h-4 text-red-600 dark:text-red-400" />
                    <span>{t('descuentos.radar_open_guide')}</span>
                </button>
            </div>

            {error && (
                <div
                    role="alert"
                    className="rounded-2xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/35 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm text-red-800 dark:text-red-200"
                >
                    <div className="flex items-center gap-2 min-w-0">
                        <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                        <span className="break-words">{error}</span>
                    </div>
                    {onRetry && (
                        <button
                            type="button"
                            onClick={onRetry}
                            className="px-3 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/60 transition-colors cursor-pointer"
                        >
                            {t('descuentos.retry')}
                        </button>
                    )}
                </div>
            )}

            <div className="relative">
                {loading && entries.length > 0 && (
                    <SurpriseLoader overlay size="sm" message={t('descuentos.loading_radar')} />
                )}

                {loading && entries.length === 0 ? (
                    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
                        <SurpriseLoader size="sm" message={t('descuentos.loading_radar')} />
                    </div>
                ) : !error && entries.length === 0 ? (
                    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl py-14 px-4 text-center space-y-2">
                        <div className="inline-flex p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-900/50 text-emerald-600 dark:text-emerald-400">
                            <ShieldCheck className="w-6 h-6" />
                        </div>
                        <p className="text-sm font-semibold text-slate-900 dark:text-white">
                            {t('descuentos.radar_empty')}
                        </p>
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                        {entries.map(entry => {
                            const borderClass =
                                entry.riskLevel === 'HIGH'
                                    ? 'border-l-red-600'
                                    : entry.riskLevel === 'MEDIUM'
                                      ? 'border-l-amber-500'
                                      : 'border-l-slate-400 dark:border-l-slate-500'

                            const pillClass =
                                entry.riskLevel === 'HIGH'
                                    ? 'bg-red-50 dark:bg-red-950/45 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                                    : entry.riskLevel === 'MEDIUM'
                                      ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'

                            const levelLabel =
                                entry.riskLevel === 'HIGH'
                                    ? t('descuentos.radar_level_high')
                                    : entry.riskLevel === 'MEDIUM'
                                      ? t('descuentos.radar_level_medium')
                                      : t('descuentos.radar_level_watch')

                            const denom = Math.max(1, safeFinite(entry.totalCount))
                            const cleanStores = Array.from(
                                new Set((entry.stores || []).map(s => cleanStoreName(s)).filter(Boolean))
                            ).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))

                            const categories = [
                                {
                                    key: 'fr',
                                    label: t('descuentos.radar_cat_fr'),
                                    count: safeFinite(entry.breakdown?.firstResponder),
                                    amount: safeFinite(entry.breakdownAmounts?.firstResponder),
                                    barClass: 'bg-red-600',
                                },
                                {
                                    key: 'emp',
                                    label: t('descuentos.radar_cat_emp'),
                                    count: safeFinite(entry.breakdown?.employee),
                                    amount: safeFinite(entry.breakdownAmounts?.employee),
                                    barClass: 'bg-amber-500',
                                },
                                {
                                    key: 'senior',
                                    label: t('descuentos.radar_cat_senior'),
                                    count: safeFinite(entry.breakdown?.senior),
                                    amount: safeFinite(entry.breakdownAmounts?.senior),
                                    barClass: 'bg-slate-500 dark:bg-slate-400',
                                },
                                {
                                    key: 'comp',
                                    label: t('descuentos.radar_cat_comp'),
                                    count: safeFinite(entry.breakdown?.compManual),
                                    amount: safeFinite(entry.breakdownAmounts?.compManual),
                                    barClass: 'bg-red-800 dark:bg-red-400',
                                },
                            ]

                            return (
                                <div
                                    key={`${entry.cashier}-${entry.highestStoreId}`}
                                    className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 ${borderClass} rounded-2xl p-4 shadow-2xs flex flex-col justify-between gap-4`}
                                >
                                    <div className="space-y-3">
                                        {/* Header tarjeta */}
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="min-w-0">
                                                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                                                    {entry.cashier || t('descuentos.unknown_cashier')}
                                                </h3>
                                                <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                                    <Store className="w-3.5 h-3.5 shrink-0" />
                                                    <span className="truncate" title={cleanStores.join(', ')}>
                                                        {t('descuentos.radar_highest_store')}: {cleanStoreName(entry.highestStore)}
                                                    </span>
                                                </div>
                                            </div>

                                            <div className="text-right shrink-0">
                                                <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border ${pillClass}`}>
                                                    <span>{levelLabel}</span>
                                                </span>
                                                <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-1">
                                                    {t('descuentos.radar_score')}: {Math.round(safeFinite(entry.riskScore))}
                                                </div>
                                            </div>
                                        </div>

                                        {/* Resumen numérico */}
                                        <div className="grid grid-cols-2 gap-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5 border border-slate-100 dark:border-slate-800">
                                            <div>
                                                <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                                                    {t('descuentos.col_total')}
                                                </div>
                                                <div className="text-sm sm:text-base font-mono tabular-nums font-bold text-red-700 dark:text-red-400">
                                                    {formatUsd(entry.totalAmount)}
                                                </div>
                                            </div>
                                            <div className="text-right">
                                                <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                                                    {t('descuentos.col_tickets')}
                                                </div>
                                                <div className="text-sm sm:text-base font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                                                    {safeFinite(entry.totalCount).toLocaleString('en-US')}
                                                </div>
                                            </div>
                                        </div>

                                        {/* Mini barras de desglose */}
                                        <div className="space-y-2">
                                            {categories.map(cat => {
                                                const widthPct = Math.max(0, Math.min(100, (cat.count / denom) * 100))
                                                return (
                                                    <div key={cat.key} className="space-y-0.5">
                                                        <div className="flex items-center justify-between text-[11px]">
                                                            <span className="font-medium text-slate-700 dark:text-slate-300 truncate pr-2">
                                                                {cat.label}
                                                            </span>
                                                            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400 shrink-0">
                                                                {cat.count} · {formatUsd(cat.amount)}
                                                            </span>
                                                        </div>
                                                        <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                                                            <div
                                                                className={`h-full rounded-full ${cat.barClass} transition-all duration-300`}
                                                                style={{ width: `${cat.count > 0 ? Math.max(4, widthPct) : 0}%` }}
                                                            />
                                                        </div>
                                                    </div>
                                                )
                                            })}
                                        </div>
                                    </div>

                                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                                        {cleanStores.length > 1 ? (
                                            <span
                                                className="text-[11px] text-slate-500 dark:text-slate-400 truncate"
                                                title={cleanStores.join(', ')}
                                            >
                                                {`${cleanStores.length} ${t('descuentos.top_stores_count')}`}
                                            </span>
                                        ) : (
                                            <span />
                                        )}
                                        <button
                                            type="button"
                                            onClick={() => onViewCashier(entry)}
                                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-red-300 hover:text-red-700 dark:hover:border-red-800 dark:hover:text-red-400 transition-colors cursor-pointer shrink-0"
                                        >
                                            <Eye className="w-3.5 h-3.5" />
                                            <span>{t('descuentos.radar_view_cashier')}</span>
                                        </button>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                )}
            </div>
        </div>
    )
}
