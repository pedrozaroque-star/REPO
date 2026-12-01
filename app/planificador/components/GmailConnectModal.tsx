/**
 * @module app/planificador/components/GmailConnectModal
 * @description OAuth consent modal requiring managers/planners to connect their Tacos Gavilan Gmail account before sending official schedule emails.
 *
 * @businessRules
 * - Passes `userId` to `/api/auth/google/start` so OAuth callback stores tokens against the logged-in user.
 * - Full bilingual support (ES/EN) and mobile safe-area scrolling.
 *
 * @dataFlow
 * ProtectedRoute useAuth().user.id -> GmailConnectModal -> /api/auth/google/start
 */

'use client'

import { motion, AnimatePresence } from 'framer-motion'
import { X, ShieldCheck } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { useAuth } from '@/components/ProtectedRoute'

interface GmailConnectModalProps {
    isOpen: boolean
    onClose: () => void
    userId?: string | number
}

export function GmailConnectModal({ isOpen, onClose, userId }: GmailConnectModalProps) {
    const { t } = useLanguage()
    const { user } = useAuth()
    const resolvedUserId = userId ?? user?.id ?? ''
    const startHref = `/api/auth/google/start?returnUrl=/planificador${resolvedUserId ? `&userId=${encodeURIComponent(String(resolvedUserId))}` : ''}`

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    onClick={onClose}
                    className="fixed inset-0 bg-slate-950/50 backdrop-blur-[2px] z-[180] flex items-center justify-center p-3 sm:p-4"
                >
                    <motion.div
                        initial={{ scale: 0.97, opacity: 0, y: 10 }}
                        animate={{ scale: 1, opacity: 1, y: 0 }}
                        exit={{ scale: 0.97, opacity: 0, y: 10 }}
                        transition={{ duration: 0.15 }}
                        onClick={(e) => e.stopPropagation()}
                        className="bg-white dark:bg-[#0F172A] rounded-2xl shadow-2xl max-w-md w-full max-h-[90dvh] overflow-y-auto border border-slate-200 dark:border-slate-800"
                    >
                        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                            <div className="flex items-center gap-2.5">
                                <div className="w-8 h-8 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
                                    <svg viewBox="0 0 24 24" className="w-4 h-4"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" /><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" /><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.84z" fill="#FBBC05" /><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" /></svg>
                                </div>
                                <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                                    {t('planner.gmail_modal.title')}
                                </h2>
                            </div>
                            <button
                                type="button"
                                onClick={onClose}
                                aria-label={t('planner.modal_shift.close_modal')}
                                className="w-8 h-8 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        <div className="p-5 space-y-4">
                            <p className="text-slate-600 dark:text-slate-300 text-sm leading-relaxed">
                                {t('planner.gmail_modal.subtitle_prefix')}<strong>{t('planner.gmail_modal.subtitle_brand')}</strong>.
                            </p>

                            <div className="bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 flex gap-3">
                                <ShieldCheck className="text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" size={18} />
                                <div className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                                    <span className="font-semibold text-slate-900 dark:text-slate-100 block mb-0.5">{t('planner.gmail_modal.why_required')}</span>
                                    {t('planner.gmail_modal.why_desc')}
                                </div>
                            </div>

                            <div className="flex flex-col gap-2 pt-1">
                                <a
                                    href={startHref}
                                    className="w-full h-10 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 px-4 rounded-lg font-semibold text-sm hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors flex items-center justify-center gap-2.5"
                                >
                                    <svg viewBox="0 0 24 24" className="w-4 h-4"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" /><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" /><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.84z" fill="#FBBC05" /><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" /></svg>
                                    {t('planner.gmail_modal.connect_now')}
                                </a>

                                <button
                                    type="button"
                                    onClick={onClose}
                                    className="h-9 text-xs font-medium text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 cursor-pointer"
                                >
                                    {t('planner.gmail_modal.cancel_draft')}
                                </button>
                            </div>
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    )
}
