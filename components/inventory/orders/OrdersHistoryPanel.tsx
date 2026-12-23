/**
 * @module components/inventory/orders/OrdersHistoryPanel
 * @description Panel rediseñado de **Historial de Órdenes** para `/inventory/orders` de **Tacos Gavilan**:
 *              paleta oficial 90/8/2, íconos vectoriales (`lucide-react`), `SurpriseLoader` obligatorio,
 *              soporte `dark:*` y paridad funcional completa (navegación semanal, alerta QuickBooks,
 *              PDF, Editar hoy / Ver días pasados, Eliminar).
 */

'use client'

import React from 'react'
import { AlertTriangle, ArrowLeft, ArrowRight, Eye, FileText, Pencil, Printer, Trash2 } from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { addDays, getMonday } from '@/app/inventory/orders/utils'

interface OrdersHistoryPanelProps {
    historyMonday: string
    setHistoryMonday: (dateStr: string) => void
    historyLoading: boolean
    historyOrders: any[]
    todayStr: string
    deletingOrderId: string | null
    loading: boolean
    handleOpenEditModal: (order: any) => void
    handleDeleteOrder: (orderId: string, qbEstimateNum: string | null) => void
}

export default function OrdersHistoryPanel({
    historyMonday,
    setHistoryMonday,
    historyLoading,
    historyOrders,
    todayStr,
    deletingOrderId,
    loading,
    handleOpenEditModal,
    handleDeleteOrder,
}: OrdersHistoryPanelProps) {
    const { t, language } = useLanguage()
    const isThisWeek = historyMonday === getMonday(new Date())

    return (
        <div className="p-5">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-4 gap-3">
                <div>
                    <h2 className="text-lg font-extrabold text-slate-900 dark:text-white tracking-tight">
                        {t('bodegaOrders.historyTab')}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {language === 'es' ? 'Pedidos registrados de la semana' : 'Registered orders for the week'}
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

            {/* Quiet Amber Warning */}
            <div className="mb-5 bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/70 p-3.5 rounded-xl flex gap-2.5 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                    <strong className="font-bold mr-1">
                        {language === 'es' ? 'Aviso operativo:' : 'Operational note:'}
                    </strong>
                    {language === 'es'
                        ? 'Editar cantidades actualiza automáticamente el Estimate en QuickBooks. Al eliminar un pedido, también se elimina definitivamente el Estimate en QuickBooks.'
                        : 'Editing quantities automatically updates the QuickBooks Estimate. Deleting an order permanently removes the QuickBooks Estimate as well.'}
                </div>
            </div>

            {historyLoading ? (
                <SurpriseLoader
                    size="md"
                    message={language === 'es' ? 'Cargando historial...' : 'Loading history...'}
                />
            ) : historyOrders.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {historyOrders.map((order: any) => {
                        const isDeleting = deletingOrderId === order.id
                        const orderedItemsCount = Array.isArray(order.inventory_order_lines)
                            ? order.inventory_order_lines.filter(
                                  (l: any) => Number(l.final_qty ?? l.adjusted_qty ?? l.calculated_qty ?? 0) > 0
                              ).length
                            : 0
                        const orderTypeBadge =
                            order.order_type === 'uniforms'
                                ? t('bodegaOrders.orderTypeUniformsBadge')
                                : order.order_type === 'liquids'
                                ? t('bodegaOrders.orderTypeLiquidsBadge')
                                : t('bodegaOrders.orderTypeDailyBadge')
                        const isToday = order.order_date === todayStr

                        return (
                            <div
                                key={order.id}
                                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-t-2 border-t-slate-900 dark:border-t-slate-500 rounded-2xl p-4 shadow-2xs hover:shadow-sm transition-shadow flex flex-col justify-between min-h-[164px]"
                            >
                                <div>
                                    <div className="flex justify-between items-start gap-2 mb-2">
                                        <div className="flex flex-col gap-1">
                                            <span className="font-extrabold text-slate-900 dark:text-white text-sm tabular-nums">
                                                {language === 'es' ? 'Pedido del' : 'Order from'} {order.order_date}
                                            </span>
                                            <span className="self-start text-[10px] px-2 py-0.5 rounded-md font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                                {orderTypeBadge.replace(/^[^\p{L}\p{N}]+/u, '').trim()}
                                            </span>
                                        </div>
                                        <span
                                            className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider border ${
                                                order.status === 'sent'
                                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                                                    : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                                            }`}
                                        >
                                            {t(`bodegaOrders.status.${order.status}`)}
                                        </span>
                                    </div>

                                    {order.qb_estimate_number && (
                                        <div className="text-xs text-emerald-700 dark:text-emerald-400 font-mono font-bold mb-1">
                                            QB #{order.qb_estimate_number}
                                        </div>
                                    )}

                                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                        {language === 'es' ? 'Creado por' : 'Created by'}: {order.created_by || 'Sistema'}
                                    </div>

                                    {order.notes && (
                                        <p className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/70 p-2 rounded-lg mt-2 border border-slate-100 dark:border-slate-700 italic truncate">
                                            &quot;{order.notes}&quot;
                                        </p>
                                    )}

                                    {order.inventory_order_lines && (
                                        <div className="text-[11px] text-slate-700 dark:text-slate-300 mt-2 font-semibold tabular-nums">
                                            {orderedItemsCount} items
                                        </div>
                                    )}
                                </div>

                                <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        {order.qb_estimate_number ? (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    window.open(`/api/inventory/orders/estimate-pdf?estimateId=${order.qb_estimate_id}`, '_blank')
                                                }
                                                className="inline-flex items-center gap-1 text-xs text-slate-700 dark:text-slate-200 hover:text-slate-900 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 px-2.5 py-1 rounded-lg font-semibold transition-colors cursor-pointer"
                                            >
                                                <Printer size={12} /> PDF
                                            </button>
                                        ) : (
                                            <span className="text-[11px] text-slate-400">{language === 'es' ? 'Sin QB' : 'No QB'}</span>
                                        )}

                                        <button
                                            type="button"
                                            onClick={() => handleOpenEditModal(order)}
                                            className={`inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                                                isToday
                                                    ? 'bg-red-50 dark:bg-red-950/50 text-[#DA291C] dark:text-red-300 border border-red-200 dark:border-red-800 hover:bg-red-100'
                                                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                                            }`}
                                        >
                                            {isToday ? <Pencil size={12} /> : <Eye size={12} />}
                                            <span>
                                                {isToday
                                                    ? language === 'es' ? 'Editar' : 'Edit'
                                                    : language === 'es' ? 'Ver' : 'View'}
                                            </span>
                                        </button>
                                    </div>

                                    <button
                                        type="button"
                                        onClick={() => handleDeleteOrder(order.id, order.qb_estimate_number)}
                                        disabled={isDeleting || loading}
                                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-[#DA291C] hover:bg-red-50 dark:hover:bg-red-950/40 px-2 py-1 rounded-lg font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                        <Trash2 size={13} className={isDeleting ? 'animate-pulse' : ''} />
                                        <span>
                                            {isDeleting
                                                ? language === 'es' ? 'Eliminando...' : 'Deleting...'
                                                : language === 'es' ? 'Eliminar' : 'Delete'}
                                        </span>
                                    </button>
                                </div>
                            </div>
                        )
                    })}
                </div>
            ) : (
                <div className="text-center py-16 text-slate-400 dark:text-slate-500 flex flex-col items-center gap-2">
                    <FileText className="w-10 h-10 text-slate-300 dark:text-slate-700" />
                    <p className="text-base font-bold text-slate-600 dark:text-slate-300">
                        {language === 'es' ? 'No hay pedidos esta semana' : 'No orders this week'}
                    </p>
                    <p className="text-xs">
                        {language === 'es'
                            ? 'Los pedidos que generes aparecerán aquí'
                            : 'Orders you create will appear here'}
                    </p>
                </div>
            )}
        </div>
    )
}
