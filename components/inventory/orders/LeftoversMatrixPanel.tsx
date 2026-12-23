/**
 * @module components/inventory/orders/LeftoversMatrixPanel
 * @description Panel rediseñado de **Sobrantes Semanales** para `/inventory/orders` de **Tacos Gavilan**:
 *              matriz limpia con paleta 90/8/2, semáforo sobrio (`Ideal 20–60%`, `Riesgo <20%`,
 *              `Exceso ≥60%`, `Agotado = 0`), soporte `dark:*` y `SurpriseLoader`.
 */

'use client'

import React from 'react'
import { ArrowLeft, ArrowRight, Package } from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { addDays, getBusinessMonday } from '@/app/inventory/orders/utils'
import { cleanPackagingLabel, getCleanLeftoverTraffic } from './order-ui-helpers'

interface LeftoversMatrixPanelProps {
    historyMonday: string
    setHistoryMonday: (dateStr: string) => void
    historyLoading: boolean
    historyCounts: Record<string, Record<string, number>>
    historyBases: Record<string, any>
    items: any[]
    weekDaysTemplate: Array<{ key: string; baseField: string; offset: number }>
    renderItemName: (name: string, className?: string) => React.ReactNode
}

export default function LeftoversMatrixPanel({
    historyMonday,
    setHistoryMonday,
    historyLoading,
    historyCounts,
    historyBases,
    items,
    weekDaysTemplate,
    renderItemName,
}: LeftoversMatrixPanelProps) {
    const { t, language } = useLanguage()
    const isThisWeek = historyMonday === getBusinessMonday(new Date())

    const historyWeekDays = weekDaysTemplate.map(d => ({
        ...d,
        dateStr: addDays(historyMonday, d.offset),
        label: t(`bodegaOrders.${d.key}`),
    }))

    const itemsWithCounts = items.filter(item => {
        const itemCounts = historyCounts[item.id]
        return itemCounts && Object.keys(itemCounts).length > 0
    })

    return (
        <div className="p-5">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-4 gap-3">
                <div>
                    <h2 className="text-lg font-extrabold text-slate-900 dark:text-white tracking-tight">
                        {t('bodegaOrders.leftoversTab')}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                        {language === 'es'
                            ? `Sobrantes capturados por día — ${itemsWithCounts.length} de ${items.length} items con datos`
                            : `Captured leftovers by day — ${itemsWithCounts.length} of ${items.length} items with data`}
                    </p>
                </div>

                <div className="inline-flex items-center bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl overflow-hidden shadow-2xs">
                    <button
                        type="button"
                        className="px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        onClick={() => setHistoryMonday(addDays(historyMonday, -7))}
                    >
                        <ArrowLeft className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                    </button>
                    <div className="px-3 py-1.5 font-bold text-xs border-x border-slate-200 dark:border-slate-800 min-w-[160px] text-center tabular-nums text-slate-900 dark:text-slate-100">
                        {isThisWeek && (
                            <span className="text-[10px] text-[#DA291C] dark:text-red-400 block font-bold uppercase tracking-wider">
                                {t('bodegaOrders.currentWeekShort')}
                            </span>
                        )}
                        {historyMonday} → {addDays(historyMonday, 6)}
                    </div>
                    <button
                        type="button"
                        className="px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        onClick={() => setHistoryMonday(addDays(historyMonday, 7))}
                    >
                        <ArrowRight className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                    </button>
                </div>
            </div>

            {/* Restrained Legend */}
            <div className="mb-4 flex flex-wrap items-center gap-2 text-[11px]">
                <span className="font-bold text-slate-500 dark:text-slate-400">% =</span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                    20–60% {language === 'es' ? 'Ideal' : 'Ideal'}
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                    &lt;20% {language === 'es' ? 'Riesgo' : 'Risk'}
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-red-50 dark:bg-red-950/40 text-[#DA291C] dark:text-red-300 border border-red-200 dark:border-red-800 font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#DA291C]" />
                    ≥60% {language === 'es' ? 'Exceso' : 'Excess'}
                </span>
                <span className="text-slate-400 dark:text-slate-500">
                    {language === 'es'
                        ? '(Sáb: <15% riesgo, 15–40% ideal, ≥40% exceso · 0 = Agotado)'
                        : '(Sat: <15% risk, 15–40% ideal, ≥40% excess · 0 = Out)'}
                </span>
            </div>

            {historyLoading ? (
                <SurpriseLoader
                    size="md"
                    message={language === 'es' ? 'Cargando sobrantes...' : 'Loading leftovers...'}
                />
            ) : items.length > 0 ? (
                <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-2xl">
                    <table className="w-full text-sm border-collapse">
                        <thead>
                            <tr className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700">
                                <th className="sticky left-0 z-10 bg-slate-50 dark:bg-slate-800 px-4 py-2.5 text-left font-bold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300 min-w-[200px] border-r border-slate-200 dark:border-slate-700">
                                    {language === 'es' ? 'Producto' : 'Product'}
                                </th>
                                {historyWeekDays.map(d => (
                                    <th key={d.key} className="p-2.5 text-center font-bold text-slate-600 dark:text-slate-300 min-w-[88px]">
                                        <div className="text-[11px]">{d.label}</div>
                                        <div className="text-[9.5px] text-slate-400 font-normal tabular-nums">{d.dateStr.slice(5)}</div>
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                            {items.map(item => {
                                const itemCounts = historyCounts[item.id] || {}
                                const itemBases = historyBases[item.id]
                                const hasAnyCounts = Object.keys(itemCounts).length > 0
                                return (
                                    <tr key={item.id} className={hasAnyCounts ? '' : 'opacity-40'}>
                                        <td className="sticky left-0 z-10 bg-white dark:bg-slate-900 px-4 py-2 border-r border-slate-200 dark:border-slate-800">
                                            <div className="flex flex-col">
                                                {item.order_unit_description && (
                                                    <span className="text-[10px] text-slate-400 font-medium leading-tight">
                                                        {cleanPackagingLabel(item.order_unit_description)}
                                                    </span>
                                                )}
                                                {renderItemName(item.excel_reference || item.name, 'text-xs font-semibold text-slate-900 dark:text-slate-100')}
                                            </div>
                                        </td>
                                        {historyWeekDays.map(d => {
                                            const leftover = itemCounts[d.dateStr]
                                            const hasVal = leftover !== undefined && leftover !== null
                                            const parVal = itemBases ? Number(itemBases[d.baseField]) || 0 : 0
                                            if (!hasVal) {
                                                return (
                                                    <td key={d.key} className="text-center text-slate-300 dark:text-slate-700 text-xs p-2">
                                                        —
                                                    </td>
                                                )
                                            }
                                            const traffic = getCleanLeftoverTraffic(leftover, parVal, d.key === 'sat')
                                            return (
                                                <td key={d.key} className={`p-0 ${traffic.cellClass}`}>
                                                    <div className="flex flex-col items-center justify-center py-2 px-1 min-h-[54px] tabular-nums">
                                                        {parVal > 0 && (
                                                            <span className="text-[9px] text-slate-400 dark:text-slate-500 font-medium leading-none">
                                                                PAR {parVal}
                                                            </span>
                                                        )}
                                                        <span className={`text-sm font-extrabold leading-tight mt-0.5 ${traffic.isOutOfStock ? 'text-[#DA291C]' : 'text-slate-900 dark:text-white'}`}>
                                                            {leftover}
                                                        </span>
                                                        {traffic.pct !== null ? (
                                                            <span className={`text-[9.5px] font-bold px-1.5 py-0.5 rounded-full mt-0.5 ${traffic.pillClass}`}>
                                                                {traffic.isOutOfStock && parVal < 8
                                                                    ? t('bodegaOrders.outOfStockShort')
                                                                    : `${traffic.pct}%`}
                                                            </span>
                                                        ) : (
                                                            <span className="text-[9px] text-slate-300 dark:text-slate-600 mt-0.5">—</span>
                                                        )}
                                                    </div>
                                                </td>
                                            )
                                        })}
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                </div>
            ) : (
                <div className="text-center py-16 text-slate-400 dark:text-slate-500 flex flex-col items-center gap-2">
                    <Package className="w-10 h-10 text-slate-300 dark:text-slate-700" />
                    <p className="text-base font-bold text-slate-600 dark:text-slate-300">
                        {language === 'es' ? 'No hay sobrantes registrados esta semana' : 'No leftovers recorded this week'}
                    </p>
                </div>
            )}
        </div>
    )
}
