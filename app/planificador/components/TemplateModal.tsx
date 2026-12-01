/**
 * @module app/planificador/components/TemplateModal
 * @description Modal to save, apply, and delete weekly schedule templates in Tacos Gavilan.
 *
 * @businessRules
 * - Applying a saved template overwrites current weekly draft shifts for the active store.
 * - Full touch and bilingual support (ES/EN) via useLanguage().
 *
 * @dataFlow
 * schedule_templates table <-> TemplateModal <-> Planner state
 */

import React from 'react'
import { motion } from 'framer-motion'
import { LayoutTemplate, X, Loader2, Save, FileDown, Trash2 } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'

export function TemplateModal({ isOpen, onClose, templates, onSave, onApply, onDelete, isSaving, name, setName }: any) {
    const { t } = useLanguage()
    if (!isOpen) return null
    return (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-slate-950/50 backdrop-blur-[2px] p-3 sm:p-4">
            <motion.div
                initial={{ opacity: 0, scale: 0.97, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ duration: 0.15 }}
                className="bg-white dark:bg-[#0F172A] rounded-2xl shadow-2xl w-full max-w-lg max-h-[90dvh] flex flex-col overflow-hidden border border-slate-200 dark:border-slate-800"
            >
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center shrink-0">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="w-9 h-9 bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 rounded-lg text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                            <LayoutTemplate size={18} />
                        </div>
                        <h3 className="font-semibold text-base text-slate-900 dark:text-white tracking-tight truncate">
                            {t('planner.template_modal.title')}
                        </h3>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('planner.modal_shift.close_modal')}
                        className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors cursor-pointer shrink-0"
                    >
                        <X size={18} />
                    </button>
                </div>

                <div className="p-5 space-y-5 flex-1 overflow-y-auto">
                    {/* SAVE SECTION */}
                    <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-2">
                            {t('planner.template_modal.save_current')}
                        </label>
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                placeholder={t('planner.template_modal.name_placeholder')}
                                className="flex-1 min-w-0 h-10 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition-colors"
                            />
                            <button
                                type="button"
                                onClick={onSave}
                                disabled={isSaving || !name.trim()}
                                className="h-10 px-4 shrink-0 bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg font-semibold text-xs transition-colors flex items-center gap-1.5 cursor-pointer"
                            >
                                {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                                {t('planner.template_modal.save_btn')}
                            </button>
                        </div>
                    </div>

                    {/* LIST SECTION */}
                    <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-2">
                            {t('planner.template_modal.saved_list')}
                        </label>
                        <div className="space-y-2 max-h-[300px] overflow-y-auto pr-1">
                            {templates.length === 0 ? (
                                <div className="text-center py-8 bg-slate-50 dark:bg-slate-900/50 rounded-xl border border-dashed border-slate-200 dark:border-slate-800">
                                    <p className="text-xs text-slate-400">{t('planner.template_modal.empty_list')}</p>
                                </div>
                            ) : (
                                templates.map((tpl: any) => (
                                    <div
                                        key={tpl.id}
                                        onClick={() => onApply(tpl.id)}
                                        className="group flex items-center justify-between gap-2 p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-50/70 dark:hover:bg-slate-800/60 cursor-pointer transition-colors"
                                    >
                                        <div className="flex items-center gap-3 min-w-0">
                                            <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center group-hover:bg-amber-50 dark:group-hover:bg-amber-950/40 transition-colors shrink-0">
                                                <FileDown size={15} className="text-slate-500 group-hover:text-amber-600 dark:group-hover:text-amber-400 transition-colors" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="font-semibold text-sm text-slate-800 dark:text-slate-100 truncate">{tpl.name}</p>
                                                <p className="text-[11px] text-slate-400 truncate">{tpl.description}</p>
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={(e) => onDelete(tpl.id, e)}
                                            aria-label={t('planner.modal_shift.delete')}
                                            className="w-8 h-8 flex items-center justify-center text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg transition-colors opacity-100 lg:opacity-0 lg:group-hover:opacity-100 shrink-0 cursor-pointer"
                                        >
                                            <Trash2 size={15} />
                                        </button>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                </div>

                <div className="px-5 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:pb-3 bg-slate-50 dark:bg-[#111827] border-t border-slate-200 dark:border-slate-800 text-center shrink-0">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                        {t('planner.template_modal.overwrite_notice')}
                    </p>
                </div>
            </motion.div>
        </div>
    )
}
