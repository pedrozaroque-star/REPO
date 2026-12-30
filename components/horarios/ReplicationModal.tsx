/**
 * @module components/horarios/ReplicationModal
 * @description Modal de confirmación para replicar turnos operativos de la semana anterior hacia días vacíos
 * de Semana 1 en `/horarios`, protegiendo siempre supervisores, ausencias y turnos ya capturados.
 *
 * @businessRules
 * - Diseño nativo SM TEG (claro + dark mode, sin gradientes oscuros tipo IA ni `Sparkles`).
 * - Copia únicamente turnos operativos en días vacíos (`ignoreDuplicates: true`).
 * - 100% bilingüe (ES/EN) vía `useLanguage()`.
 */

'use client'

import React, { useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Copy, X, Loader2, ShieldCheck } from 'lucide-react'
import { format } from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import { useLanguage } from '@/lib/i18n'
import { formatStoreName } from '@/lib/supabase'
import { addDaysISO, isoToLocalNoonDate } from '@/lib/horarios-logic'

export interface ReplicationCandidate {
  storeId: string
  storeName: string
  existingCount: number
  prevCount: number
}

interface ReplicationModalProps {
  isOpen: boolean
  loading: boolean
  weekStartISO: string
  candidates: ReplicationCandidate[]
  onDismiss: () => void
  onConfirm: () => void
}

export default function ReplicationModal({
  isOpen,
  loading,
  weekStartISO,
  candidates,
  onDismiss,
  onConfirm,
}: ReplicationModalProps) {
  const { t, language } = useLanguage()
  const locale = language === 'en' ? enUS : es

  useEffect(() => {
    if (!isOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) onDismiss()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isOpen, loading, onDismiss])

  const prevStart = isoToLocalNoonDate(addDaysISO(weekStartISO, -7))
  const prevEnd = isoToLocalNoonDate(addDaysISO(weekStartISO, -1))
  const curStart = isoToLocalNoonDate(weekStartISO)
  const curEnd = isoToLocalNoonDate(addDaysISO(weekStartISO, 6))
  const fmt = (d: Date) => format(d, language === 'en' ? 'MMM d' : 'd MMM', { locale })

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={() => !loading && onDismiss()}
          className="fixed inset-0 z-[115] flex items-center justify-center bg-slate-900/50 p-3 backdrop-blur-xs md:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="replication-modal-title"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 12 }}
            transition={{ duration: 0.16 }}
            onClick={e => e.stopPropagation()}
            className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center gap-3">
                <div className="shrink-0 rounded-xl border border-red-200 bg-red-50 p-2.5 text-red-600 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-400">
                  <Copy className="h-5 w-5" />
                </div>
                <h3 id="replication-modal-title" className="text-lg font-bold text-slate-900 dark:text-white">
                  {t('schedule.copy_week_question')}
                </h3>
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={onDismiss}
                aria-label={t('schedule.close')}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-500 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <p className="text-sm text-slate-600 dark:text-slate-300">
                {t('schedule.replication_text')}
              </p>

              <div className="space-y-1.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {t('schedule.stores_to_fill')}
                </div>
                <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/70 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-800/50">
                  {candidates.map(c => (
                    <li key={c.storeId} className="flex items-center justify-between px-3 py-2 text-xs">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {formatStoreName(c.storeName)}
                      </span>
                      <span className="tabular-nums text-slate-500 dark:text-slate-400">
                        {c.existingCount}{' '}
                        {c.existingCount === 1
                          ? t('schedule.existing_shifts_singular')
                          : t('schedule.existing_shifts')}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="space-y-1.5 rounded-xl border border-slate-200 bg-white p-3 text-xs dark:border-slate-700 dark:bg-slate-800/60">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-500 dark:text-slate-400">{t('schedule.source')}</span>
                  <span className="font-bold capitalize tabular-nums text-slate-900 dark:text-white">
                    {fmt(prevStart)} {t('schedule.word_to')} {fmt(prevEnd)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-500 dark:text-slate-400">
                    {t('schedule.destination')}
                  </span>
                  <span className="font-bold capitalize tabular-nums text-red-600 dark:text-red-400">
                    {fmt(curStart)} {t('schedule.word_to')} {fmt(curEnd)} ({t('schedule.week_1')})
                  </span>
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t('schedule.replication_skip_note')}</span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 dark:border-slate-800 dark:bg-slate-900">
              <button
                type="button"
                disabled={loading}
                onClick={onDismiss}
                className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {t('schedule.no_thanks')}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={onConfirm}
                className="inline-flex items-center gap-2 rounded-xl bg-red-600 px-5 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                {loading ? t('schedule.copying') : t('schedule.yes_copy')}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
