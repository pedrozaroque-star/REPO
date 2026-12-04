/**
 * @module app/planificador/components/PremiumConfirmModal
 * @description Confirmation and status feedback modal for planner operations (publish, clear, sync, smart generation, templates).
 *
 * @businessRules
 * - Displays bilingual confirmation prompts and a single Accept button when `type === 'success'`.
 * - Supports mobile viewports with scrollable max-height and safe-area padding above `BottomTabBar`.
 *
 * @dataFlow
 * Planner actions -> PremiumConfirmModal -> onConfirm / onClose
 */

'use client'

import React from 'react'
import { motion } from 'framer-motion'
import { AlertCircle } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'

export function PremiumConfirmModal({ isOpen, onClose, onConfirm, title, message, type = 'primary', icon: Icon, count, generating }: any) {
    const { t } = useLanguage()
    const [isBusy, setIsBusy] = React.useState(false)

    // Reset busy state if modal closes or identifying props change
    React.useEffect(() => {
        setIsBusy(false)
    }, [isOpen, count, title])

    if (!isOpen) return null

    const effectiveTitle = title || (count ? t('planner.confirm_modal.default_publish_title') : t('planner.confirm_modal.default_confirm_title'))
    const effectiveMessage = message || (count
        ? t('planner.confirm_modal.default_publish_msg').replace('{n}', String(count))
        : t('planner.confirm_modal.default_confirm_msg'))

    const confirmBtnColors: Record<string, string> = {
        primary: 'bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500',
        danger: 'bg-rose-600 hover:bg-rose-700',
        warning: 'bg-amber-600 hover:bg-amber-700',
        success: 'bg-emerald-600 hover:bg-emerald-700'
    }
    const iconStyles: Record<string, string> = {
        primary: 'bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 border-blue-200/80 dark:border-blue-800/60',
        danger: 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 border-rose-200/80 dark:border-rose-800/60',
        warning: 'bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 border-amber-200/80 dark:border-amber-800/60',
        success: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border-emerald-200/80 dark:border-emerald-800/60'
    }

    const showLoading = generating || isBusy

    return (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/50 backdrop-blur-[2px] p-3 sm:p-4">
            <motion.div
                initial={{ opacity: 0, scale: 0.97, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ duration: 0.15 }}
                className="bg-white dark:bg-[#0F172A] rounded-2xl shadow-2xl w-full max-w-md max-h-[90dvh] overflow-y-auto border border-slate-200 dark:border-slate-800"
            >
                <div className="p-6">
                    {showLoading ? (
                        <SurpriseLoader
                            size="sm"
                            message={t('planner.confirm_modal.processing_title')}
                            subMessage={t('planner.confirm_modal.processing_desc')}
                        />
                    ) : (
                        <>
                            <div className={`w-11 h-11 rounded-xl border ${iconStyles[type] || iconStyles.primary} flex items-center justify-center mb-4`}>
                                {Icon ? <Icon size={20} /> : <AlertCircle size={20} />}
                            </div>

                            <h3 className="text-base font-semibold text-slate-900 dark:text-white mb-1.5 leading-snug">
                                {effectiveTitle}
                            </h3>

                            <p className="text-slate-600 dark:text-slate-300 text-sm leading-relaxed whitespace-pre-line">
                                {effectiveMessage}
                            </p>
                        </>
                    )}
                </div>

                {!showLoading && (
                    <div className="px-6 py-3.5 bg-slate-50 dark:bg-[#111827] border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
                        {type === 'success' ? (
                            <button
                                type="button"
                                onClick={() => { onConfirm ? onConfirm() : onClose() }}
                                className={`h-9 px-5 text-white rounded-lg font-semibold text-xs ${confirmBtnColors.success} transition-colors cursor-pointer`}
                            >
                                {t('planner.confirm_modal.ok')}
                            </button>
                        ) : (
                            <>
                                <button
                                    type="button"
                                    onClick={onClose}
                                    className="h-9 px-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-lg font-medium text-xs hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                                >
                                    {t('planner.confirm_modal.cancel')}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { setIsBusy(true); onConfirm() }}
                                    disabled={isBusy}
                                    className={`h-9 px-4 text-white rounded-lg font-semibold text-xs ${confirmBtnColors[type] || confirmBtnColors.primary} transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer`}
                                >
                                    {t('planner.confirm_modal.confirm')} {count ? `(${count})` : ''}
                                </button>
                            </>
                        )}
                    </div>
                )}
            </motion.div>
        </div>
    )
}
