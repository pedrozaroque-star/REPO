/**
 * @module app/planificador/components/PrintModal
 * @description Modal wrapper around the printable weekly schedule iframe, with direct PDF/new-tab open support for mobile iOS/Android.
 *
 * @businessRules
 * - Mobile Safari/Android browsers often fail to print nested iframes reliably; opening `/planificador/imprimir` in a dedicated tab lets the OS share/save PDF natively.
 * - Full bilingual support (ES/EN) via useLanguage().
 *
 * @dataFlow
 * Planner print URL -> PrintModal iframe / new tab window.open
 */

import { X, Printer, ExternalLink } from 'lucide-react'
import { motion } from 'framer-motion'
import { toast } from '../lib/utils'
import { useLanguage } from '@/lib/i18n'

export function PrintModal({ isOpen, onClose, url }: any) {
    const { t } = useLanguage()
    if (!isOpen) return null

    const handlePrint = () => {
        const iframe = document.getElementById('print-frame') as HTMLIFrameElement
        if (iframe && iframe.contentWindow) {
            iframe.contentWindow.print()
        } else {
            toast.error(t('planner.toasts.conn_error'))
        }
    }

    const handleOpenFull = () => {
        if (url && typeof window !== 'undefined') {
            window.open(url, '_blank', 'noopener,noreferrer')
        }
    }

    return (
        <div className="fixed inset-0 z-[160] flex items-center justify-center bg-slate-950/60 backdrop-blur-[2px] p-2 sm:p-6">
            <motion.div
                initial={{ opacity: 0, scale: 0.97 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.97 }}
                transition={{ duration: 0.15 }}
                className="bg-white dark:bg-[#0F172A] rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full h-full max-w-5xl flex flex-col overflow-hidden relative"
            >
                {/* Header */}
                <div className="flex flex-wrap justify-between items-center gap-2 px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A]">
                    <h2 className="text-base font-semibold flex items-center gap-2 text-slate-900 dark:text-white">
                        <Printer size={18} className="text-slate-500" />
                        {t('planner.print_view.preview_title')}
                    </h2>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={handleOpenFull}
                            className="h-9 px-3 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-lg font-medium text-xs hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                        >
                            <ExternalLink size={14} />
                            <span className="hidden sm:inline">{t('planner.print_view.open_full_pdf')}</span>
                            <span className="sm:hidden">PDF</span>
                        </button>
                        <button
                            type="button"
                            onClick={handlePrint}
                            className="h-9 px-3.5 bg-slate-900 dark:bg-white dark:text-slate-900 text-white rounded-lg font-semibold text-xs hover:bg-slate-800 dark:hover:bg-slate-200 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                        >
                            <Printer size={14} />
                            <span className="hidden sm:inline">{t('planner.print_view.print_now')}</span>
                            <span className="sm:hidden">{t('planner.print_view.print_btn')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={onClose}
                            aria-label={t('planner.modal_shift.close_modal')}
                            className="w-8 h-8 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                        >
                            <X size={18} />
                        </button>
                    </div>
                </div>

                {/* Iframe content */}
                <div className="flex-1 bg-slate-100 dark:bg-slate-950 overflow-hidden relative">
                    <iframe
                        id="print-frame"
                        src={url}
                        className="w-full h-full border-0 block"
                        title="Print Preview"
                    />
                </div>
            </motion.div>
        </div>
    )
}
