/**
 * @module app/planificador/components/PlanificadorHeader
 * @description Top navigation and action header for the schedule planner in Tacos Gavilan.
 * Includes store selector, week selector, clone modal launcher, draft count indicator,
 * Google/Gmail OAuth connection badge, and schedule publication trigger.
 * 
 * @businessRules
 * - Store selection filters the entire schedule planner to that store's employees and shifts.
 * - Week selection navigates Monday-to-Sunday schedule weeks.
 * - All draft changes are automatically saved to Supabase.
 * - Bilingual labels and tooltips in Spanish and English via useLanguage.
 * 
 * @dataFlow
 * Planner state -> PlanificadorHeader -> User navigation / OAuth / Modal triggers
 *
 * @notes
 * - [2026-11-27] Removed redundant green "Guardado" / "Auto-Saved" header badge per user request; Gmail connection badge kept intact.
 * - [2026-11-30] Redesigned to a calm, single-row editorial toolbar (flat surfaces, unified control heights, single primary CTA, zero gradients/pulse noise).
 */

import { Calendar, Loader2, Zap, Sliders, Coffee, Copy, Mail } from 'lucide-react'
import { WeekSelector } from './WeekSelector'
import { formatDateISO, formatStoreName } from '../lib/utils'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { useLanguage } from '@/lib/i18n'
import Link from 'next/link'

export function PlanificadorHeader({
    selectedStoreId,
    setSelectedStoreId,
    stores,
    weekStart,
    currentDate,
    setCurrentDate,
    syncing,
    draftCount,
    totalShiftsCount = 0,
    handlePublish,
    showPublishInfo,
    setShowPublishInfo,
    googleConnected,
    googleEmail,
    isToolbarVisible,
    setIsToolbarVisible,
    onCloneClick,
    onConnectGmail
}: any) {
    const { t, language } = useLanguage()

    const breaksHref = `/descansos?store=${selectedStoreId}&date=${formatDateISO(currentDate)}`

    return (
        <>
            <header className="bg-white dark:bg-[#0F172A] border-b border-slate-200 dark:border-slate-800 px-4 h-[54px] flex items-center justify-between gap-3 shrink-0 z-30">
                {/* Left: Module context, store picker, week navigation */}
                <div className="flex items-center gap-2.5 min-w-0">
                    <div className="flex items-center gap-2 shrink-0">
                        <Calendar className="text-slate-500 dark:text-slate-400" size={17} />
                        <h1 className="text-[15px] font-semibold text-slate-900 dark:text-white tracking-tight hidden xl:inline">
                            {t('planner.title')}
                        </h1>
                    </div>

                    <div className="h-5 w-px bg-slate-200 dark:bg-slate-800 hidden xl:block" />

                    <select
                        value={selectedStoreId}
                        onChange={(e) => setSelectedStoreId(e.target.value)}
                        aria-label={t('planner.title')}
                        className="h-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 rounded-lg px-3 text-[13px] font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-colors cursor-pointer max-w-[190px] truncate"
                    >
                        {sortStoresAlphabetically(stores, (s: any) => formatStoreName(s.name)).map((s: any) => (
                            <option key={s.id} value={s.id}>{formatStoreName(s.name)}</option>
                        ))}
                    </select>

                    <div className="hidden sm:block shrink-0">
                        <WeekSelector currentDate={currentDate} onDateChange={setCurrentDate} weekStart={weekStart} />
                    </div>

                    {syncing && (
                        <div className="hidden lg:flex items-center gap-1.5 text-xs text-slate-400 dark:text-slate-500 font-medium pl-1">
                            <Loader2 size={13} className="animate-spin text-slate-500" />
                            <span>{t('planner.syncing')}</span>
                        </div>
                    )}
                </div>

                {/* Right: Disciplined secondary actions + quiet status + single primary publish CTA */}
                <div className="flex items-center gap-2 shrink-0">
                    {/* Secondary actions */}
                    <button
                        type="button"
                        onClick={onCloneClick}
                        className="h-9 px-3 inline-flex items-center gap-1.5 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-600 rounded-lg text-[13px] font-medium transition-colors cursor-pointer"
                    >
                        <Copy size={14} className="text-slate-500 dark:text-slate-400" />
                        <span>{t('planner.header.clone')}</span>
                    </button>

                    <Link
                        href={breaksHref}
                        className="hidden md:inline-flex h-9 px-3 items-center gap-1.5 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-600 rounded-lg text-[13px] font-medium transition-colors"
                    >
                        <Coffee size={14} className="text-amber-600 dark:text-amber-400" />
                        <span>AI Breaks</span>
                    </Link>

                    <button
                        type="button"
                        onClick={() => setIsToolbarVisible(!isToolbarVisible)}
                        className={`h-9 w-9 inline-flex items-center justify-center rounded-lg border transition-colors cursor-pointer ${
                            isToolbarVisible
                                ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                                : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-600'
                        }`}
                        title={isToolbarVisible
                            ? (language === 'en' ? 'Hide Toolbar' : 'Ocultar Barra de Herramientas')
                            : (language === 'en' ? 'Show Toolbar' : 'Mostrar Barra de Herramientas')
                        }
                        aria-label={isToolbarVisible
                            ? (language === 'en' ? 'Hide Toolbar' : 'Ocultar Barra de Herramientas')
                            : (language === 'en' ? 'Show Toolbar' : 'Mostrar Barra de Herramientas')
                        }
                    >
                        <Sliders size={15} />
                    </button>

                    <div className="h-5 w-px bg-slate-200 dark:bg-slate-800 mx-0.5 hidden sm:block" />

                    {/* Quiet draft counter */}
                    <div
                        className={`h-9 px-2.5 inline-flex items-center gap-1.5 rounded-lg border text-xs font-medium tabular-nums select-none ${
                            draftCount > 0
                                ? 'bg-amber-50/80 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 border-amber-200/80 dark:border-amber-800/60'
                                : 'bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400 border-slate-200/80 dark:border-slate-700/60'
                        }`}
                    >
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${draftCount > 0 ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-600'}`} />
                        <span className="font-semibold">{draftCount}</span>
                        <span className="hidden xl:inline">{t('planner.header.draft_label')}</span>
                    </div>

                    {/* Gmail connection status */}
                    {googleConnected ? (
                        String(googleEmail || '').trim().toLowerCase() === 'noreply@tacosgavilan.com' && onConnectGmail ? (
                            <button
                                type="button"
                                onClick={onConnectGmail}
                                className="hidden lg:inline-flex h-9 items-center gap-2 px-2.5 bg-white dark:bg-slate-900 hover:bg-amber-50 dark:hover:bg-amber-950/40 text-slate-600 dark:text-slate-300 hover:text-amber-800 dark:hover:text-amber-300 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700/80 hover:border-amber-300 dark:hover:border-amber-700/70 transition-colors cursor-pointer"
                                title={t('planner.header.gmail_fallback_tooltip')}
                            >
                                <span className="w-1.5 h-1.5 bg-amber-500 rounded-full shrink-0" />
                                <span className="max-w-[130px] truncate">{googleEmail}</span>
                            </button>
                        ) : (
                            <div
                                className="hidden lg:inline-flex h-9 items-center gap-2 px-2.5 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700/80 select-none"
                                title={language === 'en' ? `Connected as ${googleEmail}` : `Conectado como ${googleEmail}`}
                            >
                                <span className="w-1.5 h-1.5 bg-emerald-500 rounded-full shrink-0" />
                                <span className="max-w-[120px] truncate">{googleEmail}</span>
                            </div>
                        )
                    ) : (
                        <button
                            type="button"
                            onClick={onConnectGmail}
                            className="h-9 px-3 inline-flex items-center gap-1.5 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300/80 dark:border-amber-700/70 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                            title={language === 'en'
                                ? 'Connect your Tacos Gavilan Gmail account to publish schedules and send notifications'
                                : 'Vincular tu cuenta de Gmail de Tacos Gavilan para poder publicar horarios y enviar avisos'
                            }
                        >
                            <Mail size={14} />
                            <span className="hidden sm:inline">{t('planner.mobile.gmail_connect_action')}</span>
                            <span className="sm:hidden">Gmail</span>
                        </button>
                    )}

                    {/* Single Primary CTA: Publish / Re-publish */}
                    <button
                        type="button"
                        onClick={handlePublish}
                        disabled={draftCount === 0 && totalShiftsCount === 0}
                        onMouseEnter={() => setShowPublishInfo(true)}
                        onMouseLeave={() => setShowPublishInfo(false)}
                        className={`h-9 px-3.5 rounded-lg text-[13px] font-semibold transition-colors inline-flex items-center gap-1.5 ${
                            draftCount > 0
                                ? 'bg-blue-600 hover:bg-blue-700 text-white cursor-pointer'
                                : totalShiftsCount > 0
                                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500 border border-slate-200 dark:border-slate-700 cursor-not-allowed'
                        }`}
                        title={
                            draftCount > 0
                                ? `${draftCount} ${language === 'en' ? 'draft shifts pending publication' : 'turnos borrador pendientes de publicar'}`
                                : totalShiftsCount > 0
                                    ? (language === 'en' ? 'Schedule is published. Click to re-notify crew.' : 'Horario publicado. Clic para re-notificar al equipo.')
                                    : (language === 'en' ? 'No shifts to publish' : 'No hay turnos para publicar')
                        }
                    >
                        <Zap size={14} fill={draftCount > 0 || totalShiftsCount > 0 ? 'currentColor' : 'none'} />
                        <span className="hidden sm:inline whitespace-nowrap">
                            {draftCount > 0
                                ? `${t('planner.header.publish_changes')} (${draftCount})`
                                : totalShiftsCount > 0
                                    ? t('planner.header.republish')
                                    : t('planner.header.published')
                            }
                        </span>
                        <span className="sm:hidden">
                            {draftCount > 0
                                ? `${language === 'en' ? 'Publish' : 'Publicar'} (${draftCount})`
                                : totalShiftsCount > 0
                                    ? t('planner.header.republish')
                                    : '✓'
                            }
                        </span>
                    </button>
                </div>
            </header>

            {/* Narrow-tablet fallback week selector row */}
            <div className="sm:hidden flex justify-center px-4 py-2 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
                <WeekSelector currentDate={currentDate} onDateChange={setCurrentDate} weekStart={weekStart} />
            </div>
        </>
    )
}
