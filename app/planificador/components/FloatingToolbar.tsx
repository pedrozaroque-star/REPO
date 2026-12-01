/**
 * @module app/planificador/components/FloatingToolbar
 * @description Docked horizontal utility ribbon for schedule planner operations in Tacos Gavilan.
 * Provides quick access to AI Smart Generation, Schedule Templates, Store Employee Sync,
 * Printable View, Alphabetical Sorting, and Draft Clearing.
 * 
 * @businessRules
 * - Docked cleanly below the header to guarantee 0% visual obstruction of Saturday/Sunday columns.
 * - Employee sync targets the selected store exclusively.
 * - Bilingual labels and tooltips in Spanish and English via useLanguage.
 * 
 * @dataFlow
 * Planner state & actions -> FloatingToolbar buttons -> Page modal / API dispatchers
 *
 * @notes
 * - [2026-11-30] Unified into a flat, quiet operational utility strip (consistent neutral buttons with subtle semantic icons, no rainbow gradients).
 */

'use client'

import { motion, AnimatePresence } from 'framer-motion'
import { Bot, Loader2, LayoutTemplate, RefreshCcw, ArrowDownAZ, Trash2, Printer, Sparkles } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'

export function FloatingToolbar({
    handleGenerateSmart,
    isGenerating,
    showAIInfo,
    setShowAIInfo,
    setShowTemplateModal,
    handleSyncEmployees,
    isSyncingEmployees,
    showSyncInfo,
    setShowSyncInfo,
    handleResetOrder,
    showOrderInfo,
    setShowOrderInfo,
    handleClearDrafts,
    showClearInfo,
    setShowClearInfo,
    setShowTemplateInfo,
    showTemplateInfo,
    handlePrint,
    showPrintInfo,
    setShowPrintInfo
}: any) {
    const { t, language } = useLanguage()

    const neutralBtn =
        'h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md bg-white dark:bg-slate-800/90 text-slate-700 dark:text-slate-200 hover:bg-slate-100/80 dark:hover:bg-slate-700/80 border border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 text-xs font-medium transition-colors cursor-pointer'

    return (
        <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.16 }}
            className="w-full bg-slate-50 dark:bg-[#111827] border-b border-slate-200 dark:border-slate-800 px-4 py-1.5 flex items-center justify-between gap-2 z-20 shrink-0"
        >
            <div className="flex items-center gap-1.5 flex-wrap">
                {/* AI Smart Schedule */}
                <div className="relative">
                    <button
                        type="button"
                        onClick={handleGenerateSmart}
                        disabled={isGenerating}
                        onMouseEnter={() => setShowAIInfo(true)}
                        onMouseLeave={() => setShowAIInfo(false)}
                        className={`h-8 px-3 inline-flex items-center gap-1.5 rounded-md text-xs font-semibold transition-colors ${
                            isGenerating
                                ? 'bg-slate-100 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 cursor-not-allowed'
                                : 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-white cursor-pointer'
                        }`}
                    >
                        {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Bot size={14} />}
                        <span className="hidden sm:inline">
                            {language === 'en' ? 'Smart Generator (AI)' : 'Generador Inteligente (IA)'}
                        </span>
                        <span className="sm:hidden">IA</span>
                    </button>

                    <AnimatePresence>
                        {showAIInfo && (
                            <motion.div
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: 4 }}
                                transition={{ duration: 0.12 }}
                                className="absolute left-0 top-full mt-2 w-72 p-3 bg-slate-900 text-white rounded-lg shadow-xl border border-slate-700/80 z-[100]"
                            >
                                <div className="flex items-center gap-1.5 mb-1 text-slate-200">
                                    <Sparkles size={13} className="text-blue-400" />
                                    <h4 className="text-[11px] font-semibold uppercase tracking-wide">{t('planner.tooltips.ai_generator.title')}</h4>
                                </div>
                                <p className="text-xs text-slate-300 leading-relaxed">
                                    {t('planner.tooltips.ai_generator.description')}
                                </p>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>

                {/* Templates */}
                <div className="relative">
                    <button
                        type="button"
                        onClick={() => setShowTemplateModal(true)}
                        onMouseEnter={() => setShowTemplateInfo(true)}
                        onMouseLeave={() => setShowTemplateInfo(false)}
                        className={neutralBtn}
                    >
                        <LayoutTemplate size={14} className="text-amber-600 dark:text-amber-400" />
                        <span>{language === 'en' ? 'Templates' : 'Plantillas'}</span>
                    </button>

                    <AnimatePresence>
                        {showTemplateInfo && (
                            <motion.div
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: 4 }}
                                transition={{ duration: 0.12 }}
                                className="absolute left-0 top-full mt-2 w-64 p-3 bg-slate-900 text-white rounded-lg shadow-xl border border-slate-700/80 z-[100]"
                            >
                                <div className="flex items-center gap-1.5 mb-1 text-amber-400">
                                    <LayoutTemplate size={13} />
                                    <h4 className="text-[11px] font-semibold uppercase tracking-wide">{t('planner.tooltips.template.title')}</h4>
                                </div>
                                <p className="text-xs text-slate-300 leading-relaxed">{t('planner.tooltips.template.description')}</p>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>

                <div className="h-4 w-px bg-slate-200 dark:bg-slate-700 mx-1 hidden sm:block" />

                {/* Sync Store Employees */}
                <div className="relative">
                    <button
                        type="button"
                        onClick={handleSyncEmployees}
                        disabled={isSyncingEmployees}
                        onMouseEnter={() => setShowSyncInfo(true)}
                        onMouseLeave={() => setShowSyncInfo(false)}
                        className={neutralBtn}
                    >
                        <RefreshCcw size={13} className={isSyncingEmployees ? 'animate-spin text-blue-600' : 'text-slate-500 dark:text-slate-400'} />
                        <span className="hidden sm:inline">
                            {language === 'en' ? 'Sync Store Employees' : 'Sincronizar Tienda'}
                        </span>
                        <span className="sm:hidden">Sync</span>
                    </button>

                    <AnimatePresence>
                        {showSyncInfo && (
                            <motion.div
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: 4 }}
                                transition={{ duration: 0.12 }}
                                className="absolute left-0 top-full mt-2 w-68 p-3 bg-slate-900 text-white rounded-lg shadow-xl border border-slate-700/80 z-[100]"
                            >
                                <div className="flex items-center gap-1.5 mb-1 text-slate-200">
                                    <RefreshCcw size={13} className="text-blue-400" />
                                    <h4 className="text-[11px] font-semibold uppercase tracking-wide">{t('planner.tooltips.sync.title')}</h4>
                                </div>
                                <p className="text-xs text-slate-300 leading-relaxed">{t('planner.tooltips.sync.description')}</p>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>

                {/* Print */}
                <div className="relative">
                    <button
                        type="button"
                        onClick={handlePrint}
                        onMouseEnter={() => setShowPrintInfo(true)}
                        onMouseLeave={() => setShowPrintInfo(false)}
                        className={neutralBtn}
                    >
                        <Printer size={13} className="text-slate-500 dark:text-slate-400" />
                        <span className="hidden sm:inline">
                            {language === 'en' ? 'Print Schedule' : 'Imprimir'}
                        </span>
                    </button>

                    <AnimatePresence>
                        {showPrintInfo && (
                            <motion.div
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: 4 }}
                                transition={{ duration: 0.12 }}
                                className="absolute left-0 top-full mt-2 w-60 p-3 bg-slate-900 text-white rounded-lg shadow-xl border border-slate-700/80 z-[100]"
                            >
                                <div className="flex items-center gap-1.5 mb-1 text-slate-200">
                                    <Printer size={13} />
                                    <h4 className="text-[11px] font-semibold uppercase tracking-wide">{t('planner.tooltips.print.title')}</h4>
                                </div>
                                <p className="text-xs text-slate-300 leading-relaxed">{t('planner.tooltips.print.description')}</p>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>

                {/* Sort A-Z */}
                <div className="relative">
                    <button
                        type="button"
                        onClick={handleResetOrder}
                        onMouseEnter={() => setShowOrderInfo(true)}
                        onMouseLeave={() => setShowOrderInfo(false)}
                        className={neutralBtn}
                    >
                        <ArrowDownAZ size={14} className="text-slate-500 dark:text-slate-400" />
                        <span className="hidden sm:inline">
                            {language === 'en' ? 'Sort A-Z' : 'Ordenar A-Z'}
                        </span>
                    </button>

                    <AnimatePresence>
                        {showOrderInfo && (
                            <motion.div
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: 4 }}
                                transition={{ duration: 0.12 }}
                                className="absolute left-0 top-full mt-2 w-60 p-3 bg-slate-900 text-white rounded-lg shadow-xl border border-slate-700/80 z-[100]"
                            >
                                <div className="flex items-center gap-1.5 mb-1 text-slate-200">
                                    <ArrowDownAZ size={13} />
                                    <h4 className="text-[11px] font-semibold uppercase tracking-wide">{t('planner.tooltips.sort.title')}</h4>
                                </div>
                                <p className="text-xs text-slate-300 leading-relaxed">{t('planner.tooltips.sort.description')}</p>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>
            </div>

            {/* Danger Action: Clear Week */}
            <div className="relative shrink-0">
                <button
                    type="button"
                    onClick={handleClearDrafts}
                    onMouseEnter={() => setShowClearInfo(true)}
                    onMouseLeave={() => setShowClearInfo(false)}
                    className="h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md bg-white dark:bg-slate-800/90 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 hover:border-rose-200 dark:hover:border-rose-800/70 text-xs font-medium transition-colors cursor-pointer"
                >
                    <Trash2 size={13} />
                    <span className="hidden sm:inline">
                        {language === 'en' ? 'Clear Week' : 'Limpiar Semana'}
                    </span>
                </button>

                <AnimatePresence>
                    {showClearInfo && (
                        <motion.div
                            initial={{ opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: 4 }}
                            transition={{ duration: 0.12 }}
                            className="absolute right-0 top-full mt-2 w-64 p-3 bg-slate-900 text-white rounded-lg shadow-xl border border-slate-700/80 z-[100]"
                        >
                            <div className="flex items-center gap-1.5 mb-1 text-rose-400">
                                <Trash2 size={13} />
                                <h4 className="text-[11px] font-semibold uppercase tracking-wide">{t('planner.tooltips.clear.title')}</h4>
                            </div>
                            <p className="text-xs text-slate-300 leading-relaxed">{t('planner.tooltips.clear.description')}</p>
                        </motion.div>
                    )}
                </AnimatePresence>
            </div>
        </motion.div>
    )
}
