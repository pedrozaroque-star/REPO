/**
 * @module components/horarios/PlannerSyncModal
 * @description Modal de auditoría y reconciliación en vivo entre `/planificador` (`shifts`) y `/horarios` (`schedules`).
 * Muestra por cada sucursal el estado exacto de sincronización: turnos publicados, borradores pendientes,
 * coincidencias exactas, turnos faltantes o desfasados, conflictos con ausencias RONOS, líderes sin vínculo
 * `toast_guid` y fecha de última publicación. Permite sincronizar una tienda individual o todas en 1 clic.
 *
 * @businessRules
 * - Diseño nativo SM TEG (cabecera limpia clara, borde sutil, rojo corporativo para acción principal, dark mode completo).
 * - Indicador oficial `<SurpriseLoader size="sm" />` durante la validación.
 * - 100% bilingüe (ES/EN) vía `useLanguage()`.
 *
 * @dataFlow
 * - Consume `report` proveniente de `GET /api/schedule/sync-planner` y dispara `onSyncStore` / `onSyncAll`.
 */

'use client'

import React, { useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  X,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Clock,
  Link2Off,
  FileEdit,
  Loader2,
  ShieldAlert,
} from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { formatStoreName } from '@/lib/supabase'
import type { PlannerSyncReport, StorePlannerSyncStatus } from '@/lib/sync-planner-to-schedules'

interface PlannerSyncModalProps {
  isOpen: boolean
  onClose: () => void
  report: PlannerSyncReport | null
  loading: boolean
  error: string | null
  syncing: boolean
  canEdit: boolean
  onRefresh: () => void
  onSyncStore: (storeId: number) => void
  onSyncAll: () => void
}

function formatPublishedTimestamp(iso: string | null, lang: string): string {
  if (!iso) return '—'
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-MX', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(d)
  } catch {
    return '—'
  }
}

export default function PlannerSyncModal({
  isOpen,
  onClose,
  report,
  loading,
  error,
  syncing,
  canEdit,
  onRefresh,
  onSyncStore,
  onSyncAll,
}: PlannerSyncModalProps) {
  const { t, language } = useLanguage()
  const [filterMode, setFilterMode] = useState<'all' | 'attention'>('all')

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose])

  const storesList: StorePlannerSyncStatus[] = report
    ? report.stores.filter(s => (filterMode === 'attention' ? s.status !== 'synced' : true))
    : []

  const getStatusBadge = (st: StorePlannerSyncStatus) => {
    if (st.status === 'synced') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          {t('schedule.sync_status_synced')}
        </span>
      )
    }
    if (st.status === 'needs_sync') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300">
          <AlertCircle className="h-3 w-3" />
          {t('schedule.sync_status_needs_sync')}
        </span>
      )
    }
    if (st.status === 'warning') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
          <AlertTriangle className="h-3 w-3" />
          {t('schedule.sync_status_warning')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
        <Clock className="h-3 w-3" />
        {t('schedule.sync_status_no_published')}
      </span>
    )
  }

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-900/50 p-3 backdrop-blur-xs md:p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="planner-sync-modal-title"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 12 }}
            transition={{ duration: 0.18 }}
            onClick={e => e.stopPropagation()}
            className="flex max-h-[92dvh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
          >
            {/* Header limpio estilo SM TEG */}
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex min-w-0 items-center gap-3">
                <div className="shrink-0 rounded-xl border border-red-200 bg-red-50 p-2.5 text-red-600 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-400">
                  <RefreshCw className={`h-5 w-5 ${loading || syncing ? 'animate-spin' : ''}`} />
                </div>
                <div className="min-w-0">
                  <h2
                    id="planner-sync-modal-title"
                    className="truncate text-lg font-bold text-slate-900 dark:text-white"
                  >
                    {t('schedule.sync_audit_title')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {report
                      ? `${t('schedule.sync_audit_range')}: ${report.startDate} → ${report.endDate}`
                      : t('schedule.sync_audit_subtitle')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={t('schedule.close')}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto px-5 py-4">
              {loading ? (
                <div className="py-12">
                  <SurpriseLoader size="sm" message={t('schedule.sync_audit_loading')} />
                </div>
              ) : error ? (
                <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                  <div className="flex items-center gap-2 font-semibold">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{error}</span>
                  </div>
                </div>
              ) : report ? (
                <div className="space-y-4">
                  {/* KPIs */}
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                    <div className="rounded-xl border border-slate-200 border-l-4 border-l-emerald-500 bg-white p-3 dark:border-slate-800 dark:bg-slate-800/60">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        {t('schedule.sync_kpi_stores_ok')}
                      </div>
                      <div className="mt-1 text-xl font-bold tabular-nums text-slate-900 dark:text-white">
                        {report.syncedStores}/{report.totalStores}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 border-l-4 border-l-red-500 bg-white p-3 dark:border-slate-800 dark:bg-slate-800/60">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        {t('schedule.sync_kpi_diff')}
                      </div>
                      <div className="mt-1 text-xl font-bold tabular-nums text-red-600 dark:text-red-400">
                        {report.totalMissing + report.totalMismatches}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 border-l-4 border-l-amber-500 bg-white p-3 dark:border-slate-800 dark:bg-slate-800/60">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        {t('schedule.sync_kpi_drafts')}
                      </div>
                      <div className="mt-1 text-xl font-bold tabular-nums text-amber-600 dark:text-amber-400">
                        {report.totalDraftDays}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 border-l-4 border-l-rose-500 bg-white p-3 dark:border-slate-800 dark:bg-slate-800/60">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        {t('schedule.sync_kpi_conflicts')}
                      </div>
                      <div className="mt-1 text-xl font-bold tabular-nums text-rose-600 dark:text-rose-400">
                        {report.totalAbsenceConflicts}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 border-l-4 border-l-slate-400 bg-white p-3 dark:border-slate-800 dark:bg-slate-800/60">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        {t('schedule.sync_kpi_unlinked')}
                      </div>
                      <div className="mt-1 text-xl font-bold tabular-nums text-slate-900 dark:text-white">
                        {report.totalUnlinkedLeaders}
                      </div>
                    </div>
                  </div>

                  {/* Controles de filtro */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 p-1 dark:border-slate-700 dark:bg-slate-800">
                      <button
                        type="button"
                        onClick={() => setFilterMode('all')}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                          filterMode === 'all'
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                        }`}
                      >
                        {t('schedule.all_stores')} ({report.stores.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setFilterMode('attention')}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                          filterMode === 'attention'
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                        }`}
                      >
                        {t('schedule.sync_filter_attention')} (
                        {report.stores.filter(s => s.status !== 'synced').length})
                      </button>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {t('schedule.sync_protection_note')}
                    </p>
                  </div>

                  {/* Tabla por sucursal */}
                  <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                    <table className="w-full min-w-[700px] text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wide text-slate-600 dark:border-slate-800 dark:bg-slate-800/80 dark:text-slate-300">
                        <tr>
                          <th className="px-3 py-2.5">{t('schedule.col_store')}</th>
                          <th className="px-3 py-2.5">{t('schedule.col_last_published')}</th>
                          <th className="px-2 py-2.5 text-center">{t('schedule.col_published')}</th>
                          <th className="px-2 py-2.5 text-center">{t('schedule.col_matched')}</th>
                          <th className="px-2 py-2.5 text-center">{t('schedule.col_drafts')}</th>
                          <th className="px-2 py-2.5 text-center">{t('schedule.col_diff')}</th>
                          <th className="px-2 py-2.5 text-center">{t('schedule.col_conflicts')}</th>
                          <th className="px-3 py-2.5">{t('schedule.col_status')}</th>
                          {canEdit && <th className="px-3 py-2.5 text-right">{t('schedule.col_action')}</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 bg-white dark:divide-slate-800 dark:bg-slate-900">
                        {storesList.length === 0 ? (
                          <tr>
                            <td colSpan={canEdit ? 9 : 8} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                              {t('schedule.sync_all_clean')}
                            </td>
                          </tr>
                        ) : (
                          storesList.map(st => {
                            const diffCount = st.missingInHorarios + st.timeMismatches
                            return (
                              <tr key={st.storeId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                                <td className="px-3 py-2.5 font-semibold text-slate-900 dark:text-white">
                                  <div>{formatStoreName(st.storeName)}</div>
                                  {st.unlinkedLeaders.length > 0 && (
                                    <div className="mt-0.5 flex items-center gap-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                      <Link2Off className="h-3 w-3 shrink-0" />
                                      <span>
                                        {t('schedule.sync_unlinked_prefix')}:{' '}
                                        {st.unlinkedLeaders.map(l => l.name).join(', ')}
                                      </span>
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 tabular-nums text-slate-600 dark:text-slate-300">
                                  {formatPublishedTimestamp(st.lastPublishedAt, language)}
                                </td>
                                <td className="px-2 py-2.5 text-center font-semibold tabular-nums text-slate-800 dark:text-slate-200">
                                  {st.publishedDays}
                                </td>
                                <td className="px-2 py-2.5 text-center font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                                  {st.exactMatches}
                                </td>
                                <td className="px-2 py-2.5 text-center font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                                  {st.draftDays > 0 ? st.draftDays : '—'}
                                </td>
                                <td className="px-2 py-2.5 text-center font-semibold tabular-nums text-red-600 dark:text-red-400">
                                  {diffCount > 0 ? diffCount : '—'}
                                </td>
                                <td className="px-2 py-2.5 text-center font-semibold tabular-nums text-rose-600 dark:text-rose-400">
                                  {st.absenceConflicts > 0 ? st.absenceConflicts : '—'}
                                </td>
                                <td className="px-3 py-2.5">{getStatusBadge(st)}</td>
                                {canEdit && (
                                  <td className="px-3 py-2.5 text-right">
                                    <button
                                      type="button"
                                      disabled={syncing}
                                      onClick={() => onSyncStore(st.storeId)}
                                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                                    >
                                      {syncing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                                      {t('schedule.sync_short')}
                                    </button>
                                  </td>
                                )}
                              </tr>
                            )
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Detalle de hallazgos concretos */}
                  {report.issues.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                        <ShieldAlert className="h-4 w-4 text-amber-600" />
                        {t('schedule.sync_issues_title')} ({report.issues.length})
                      </h3>
                      <div className="max-h-56 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50/60 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-800/40">
                        {report.issues.map((issue, idx) => (
                          <div
                            key={`${issue.storeId}-${issue.userId}-${issue.date}-${issue.type}-${idx}`}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <span className="font-semibold text-slate-900 dark:text-white">
                                {formatStoreName(issue.storeName)}
                              </span>
                              <span className="mx-1.5 text-slate-400">·</span>
                              <span className="text-slate-700 dark:text-slate-200">{issue.userName}</span>
                              <span className="mx-1.5 text-slate-400">·</span>
                              <span className="tabular-nums text-slate-600 dark:text-slate-300">{issue.date}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              {issue.type === 'missing_in_horarios' && (
                                <span className="rounded-md border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300">
                                  {t('schedule.issue_missing')}: {issue.plannerTime}
                                </span>
                              )}
                              {issue.type === 'time_mismatch' && (
                                <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                  {t('schedule.issue_mismatch')}: {issue.horariosTime} → {issue.plannerTime}
                                </span>
                              )}
                              {issue.type === 'absence_conflict' && (
                                <span className="rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-300">
                                  {t('schedule.issue_absence_conflict')}: {issue.horariosLabel} vs {issue.plannerTime}
                                </span>
                              )}
                              {issue.type === 'draft_pending' && (
                                <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                  <FileEdit className="h-3 w-3" />
                                  {t('schedule.issue_draft')}: {issue.plannerTime}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </div>

            {/* Footer limpio */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 dark:border-slate-800 dark:bg-slate-900">
              <button
                type="button"
                disabled={loading || syncing}
                onClick={onRefresh}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                {t('schedule.revalidate')}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  {t('schedule.close')}
                </button>
                {canEdit && (
                  <button
                    type="button"
                    disabled={syncing || loading}
                    onClick={onSyncAll}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    {t('schedule.sync_all_stores')}
                  </button>
                )}
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
