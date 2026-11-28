/**
 * @module app/admin/salud-sistema/page
 * @description Módulo interactivo v2 de monitoreo y diagnóstico en vivo de la infraestructura (Supabase BD + Storage, Toast POS, Vercel, sitio público tacosgavilan.com e integraciones).
 * Permite a la dirección (Carlos / Administradores) supervisar el tamaño real de PostgreSQL vs Spend Cap (8 GB),
 * cuota de Supabase Storage (100 GB), salud interna del motor PostgreSQL (conexiones, Cache Hit Ratio RAM, uptime,
 * consultas lentas, detección de reinicios OOM), Top 6 tablas más pesadas en MB reales, frescura de ventas Toast
 * por sucursal y disparar auditorías con envío de reporte al correo.
 *
 * @businessRules
 * - Acceso exclusivo para administradores (`<ProtectedRoute allowedRoles={['admin']}>`).
 * - Envía `Authorization: Bearer <teg_token>` si existe en `localStorage` junto con cookies de sesión.
 * - Si el endpoint responde con error HTTP o de diagnóstico, expone el error real en pantalla en vez de simular `0 GB / SISTEMA ÓPTIMO`.
 * - Base de Datos PostgreSQL: Preventivo `6.0 GB` (75%), Crítico `7.2 GB` (90%) del Spend Cap de `8 GB`.
 * - Supabase Storage: Preventivo `75 GB` (75%), Crítico `90 GB` (90%) de la cuota Pro de `100 GB`.
 *
 * @dataFlow
 * - Client (`fetch` + `Bearer teg_token`) -> GET `/api/cron/monitor-system-health` -> `lib/system-health-sentinel.ts` -> RPCs Supabase & Pings HTTP -> Render UI bilingüe.
 *
 * @notes
 * - Cumple 100% con el protocolo i18n bilingüe (Español / Inglés) en `lib/i18n.tsx`.
 * - 2026-11-28 (v2): Añadidas tarjetas de Motor PostgreSQL, Supabase Storage 100 GB, Top 6 tablas por MB reales, tendencia de disco, sitio público `tacosgavilan.com` y salud de integraciones.
 */

'use client'

import React, { useState, useEffect } from 'react'
import ProtectedRoute from '@/components/ProtectedRoute'
import { useLanguage } from '@/lib/i18n'
import {
    Shield, RefreshCw, Mail, Database, Server, AlertTriangle,
    CheckCircle2, HardDrive, Flame, Activity, AlertOctagon, Info,
    FolderOpen, Globe, Cpu, Link2, TrendingUp
} from 'lucide-react'
import { HealthReport } from '@/lib/system-health-sentinel'
import { stripStoreNumberTokensInText } from '@/lib/store-display'

function SystemHealthContent() {
    const { t } = useLanguage()
    const [report, setReport] = useState<HealthReport | null>(null)
    const [loading, setLoading] = useState(true)
    const [refreshing, setRefreshing] = useState(false)
    const [sendingEmail, setSendingEmail] = useState(false)
    const [fetchError, setFetchError] = useState<string | null>(null)
    const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null)

    const fetchHealth = async (forceEmail = false) => {
        try {
            if (forceEmail) setSendingEmail(true)
            else setRefreshing(true)
            setFetchError(null)

            const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
            const headers: Record<string, string> = {}
            if (token && token !== 'null' && token !== 'undefined') {
                headers['Authorization'] = `Bearer ${token}`
            }

            const res = await fetch(`/api/cron/monitor-system-health${forceEmail ? '?forceEmail=true' : ''}`, {
                cache: 'no-store',
                credentials: 'include',
                headers
            })
            const data = await res.json().catch(() => null)

            if (!res.ok || !data?.success || !data?.report) {
                const errMsg = data?.error || `HTTP ${res.status} ${res.statusText || ''}`.trim()
                throw new Error(errMsg)
            }

            setReport(data.report)
            if (forceEmail) {
                setToastMessage({
                    text: t('system_health.toast_email_success'),
                    type: 'success'
                })
            }
        } catch (err: any) {
            const msg = err?.message || 'Error HTTP'
            console.error('Error fetching system health:', err)
            setFetchError(msg)
            if (forceEmail) {
                setToastMessage({
                    text: `${t('system_health.toast_email_error')} (${msg})`,
                    type: 'error'
                })
            }
        } finally {
            setLoading(false)
            setRefreshing(false)
            setSendingEmail(false)
            if (forceEmail) {
                setTimeout(() => setToastMessage(null), 5000)
            }
        }
    }

    useEffect(() => {
        fetchHealth(false)
    }, [])

    if (loading) {
        return (
            <div className="p-6 max-w-6xl mx-auto flex flex-col items-center justify-center min-h-[60vh] text-slate-500">
                <RefreshCw className="animate-spin text-blue-600 mb-4" size={36} />
                <p className="font-medium text-sm">{t('system_health.running')}</p>
            </div>
        )
    }

    if (!report) {
        return (
            <div className="p-4 sm:p-6 max-w-3xl mx-auto">
                <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-xl p-6 shadow-sm space-y-4">
                    <div className="flex items-start gap-3 text-red-800 dark:text-red-300">
                        <AlertOctagon className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" size={24} />
                        <div className="space-y-1">
                            <h1 className="text-base font-bold">{t('system_health.title')}</h1>
                            <p className="text-xs font-mono break-words">{fetchError}</p>
                        </div>
                    </div>
                    <button
                        onClick={() => fetchHealth(false)}
                        disabled={refreshing}
                        className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors disabled:opacity-50"
                    >
                        <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
                        <span>{refreshing ? t('system_health.running') : t('system_health.refresh_button')}</span>
                    </button>
                </div>
            </div>
        )
    }

    const isWarning = report.overallStatus === 'WARNING'
    const isCritical = report.overallStatus === 'CRITICAL'

    const usagePercent = report.storage.usagePercent || 0
    const estimatedGb = report.storage.estimatedTotalGb || 0
    const maxGb = report.storage.maxDiskGb || 8.0
    const headroomGb = report.storage.headroomGb || 0
    const dm = report.databaseMetrics
    const sb = report.storageBuckets
    const trend = report.storageTrend

    return (
        <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm">
                <div className="flex items-center gap-3.5">
                    <div className={`p-3 rounded-xl ${isCritical ? 'bg-red-500/10 text-red-500' : isWarning ? 'bg-amber-500/10 text-amber-500' : 'bg-emerald-500/10 text-emerald-600'}`}>
                        <Shield size={28} />
                    </div>
                    <div>
                        <div className="flex flex-wrap items-center gap-2.5">
                            <h1 className="text-xl font-bold text-slate-900 dark:text-white">
                                {t('system_health.title')}
                            </h1>
                            <span className={`text-xs font-black uppercase px-2.5 py-0.5 rounded-full tracking-wider ${isCritical ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400 border border-red-200' : isWarning ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-400 border border-amber-200' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-400 border border-emerald-200'}`}>
                                {isCritical
                                    ? t('system_health.status_critical')
                                    : isWarning
                                        ? t('system_health.status_warning')
                                        : t('system_health.status_healthy')}
                            </span>
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {t('system_health.subtitle')} • {report.timestamp ? new Date(report.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                        </p>
                    </div>
                </div>

                <div className="flex items-center gap-2.5 self-end sm:self-auto">
                    <button
                        onClick={() => fetchHealth(false)}
                        disabled={refreshing || sendingEmail}
                        className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors disabled:opacity-50"
                    >
                        <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
                        {refreshing ? t('system_health.running') : t('system_health.refresh_button')}
                    </button>

                    <button
                        onClick={() => fetchHealth(true)}
                        disabled={refreshing || sendingEmail}
                        className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg shadow-sm transition-colors disabled:opacity-50"
                    >
                        <Mail size={14} className={sendingEmail ? 'animate-pulse' : ''} />
                        {sendingEmail ? t('system_health.sending') : t('system_health.email_button')}
                    </button>
                </div>
            </div>

            {fetchError && (
                <div className="p-3.5 rounded-lg text-xs font-mono flex items-center justify-between border bg-red-50 text-red-800 border-red-200 dark:bg-red-950 dark:text-red-300">
                    <span>{fetchError}</span>
                    <button onClick={() => setFetchError(null)} className="text-xs opacity-75 hover:opacity-100 font-bold ml-4">✕</button>
                </div>
            )}

            {/* Toast Notification */}
            {toastMessage && (
                <div className={`p-3.5 rounded-lg text-sm font-medium flex items-center justify-between border ${toastMessage.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950 dark:text-red-300'}`}>
                    <span>{toastMessage.text}</span>
                    <button onClick={() => setToastMessage(null)} className="text-xs opacity-75 hover:opacity-100 font-bold ml-4">✕</button>
                </div>
            )}

            {/* Alertas Activas */}
            {report.alerts && report.alerts.length > 0 && (
                <div className={`p-4 rounded-xl border ${isCritical ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900 text-red-900 dark:text-red-300' : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900 text-amber-900 dark:text-amber-300'}`}>
                    <div className="flex items-center gap-2 font-bold text-sm mb-2">
                        {isCritical ? <AlertOctagon size={18} /> : <AlertTriangle size={18} />}
                        <span>{t('system_health.card_action_title')}</span>
                    </div>
                    <ul className="list-disc list-inside text-xs space-y-1">
                        {report.alerts.map((a, i) => (
                            <li key={i}>{stripStoreNumberTokensInText(a)}</li>
                        ))}
                    </ul>
                </div>
            )}

            {/* Card 1: Base de Datos PostgreSQL & Spend Cap */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <HardDrive className="text-blue-600" size={20} />
                        <h2 className="text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                            {t('system_health.card_storage_title')}
                        </h2>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${report.storage.isExactDbSize ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>
                            {report.storage.isExactDbSize ? t('system_health.exact_pg_badge') : t('system_health.estimated_badge')}
                        </span>
                    </div>
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                        {t('system_health.storage_used')}: <strong className="text-slate-900 dark:text-white">{estimatedGb} GB</strong> / {maxGb} GB ({usagePercent}%)
                    </span>
                </div>

                {/* Progress Bar with Threshold Markers */}
                <div className="space-y-1.5">
                    <div className="relative w-full bg-slate-100 dark:bg-slate-800 rounded-full h-4 overflow-hidden border border-slate-200 dark:border-slate-700">
                        <div
                            className={`h-full transition-all duration-500 rounded-full ${usagePercent > 90 ? 'bg-red-500' : usagePercent > 75 ? 'bg-amber-500' : 'bg-blue-600'}`}
                            style={{ width: `${Math.min(usagePercent, 100)}%` }}
                        />
                    </div>
                    <div className="flex justify-between text-[11px] text-slate-500 dark:text-slate-400 px-0.5">
                        <span>0 GB</span>
                        <span className="text-amber-600 dark:text-amber-400 font-semibold">{t('system_health.warning_threshold')}</span>
                        <span className="text-red-600 dark:text-red-400 font-semibold">{t('system_health.critical_threshold')}</span>
                        <span className="font-bold text-slate-800 dark:text-slate-200">8.0 GB</span>
                    </div>
                </div>

                {/* Metric Box */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                    <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                        <div className="text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.storage_used')}</div>
                        <div className="text-lg font-extrabold text-slate-900 dark:text-white mt-0.5">{estimatedGb} GB</div>
                    </div>
                    <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                        <div className="text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.storage_free')}</div>
                        <div className="text-lg font-extrabold text-emerald-600 dark:text-emerald-400 mt-0.5">{headroomGb} GB</div>
                    </div>
                    <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                        <div className="text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.warning_threshold')}</div>
                        <div className="text-lg font-extrabold text-amber-600 dark:text-amber-400 mt-0.5">6.0 GB</div>
                    </div>
                    <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                        <div className="text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.storage_limit')}</div>
                        <div className="text-lg font-extrabold text-slate-900 dark:text-white mt-0.5">8.0 GB</div>
                    </div>
                </div>

                {/* Growth Trend & Runway */}
                {trend && (
                    <div className="bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 rounded-lg p-3 text-xs text-slate-700 dark:text-slate-300 flex items-center gap-2.5 flex-wrap">
                        <TrendingUp size={15} className="text-blue-600 shrink-0" />
                        {trend.statusLabel === 'insufficient' ? (
                            <span>{t('system_health.trend_accumulating')}</span>
                        ) : (
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                                {trend.delta7dMb !== null && (
                                    <span>
                                        {t('system_health.trend_7d')}: <strong>{trend.delta7dMb > 0 ? `+${trend.delta7dMb}` : trend.delta7dMb} MB</strong>
                                    </span>
                                )}
                                {trend.delta30dMb !== null && (
                                    <span>
                                        {t('system_health.trend_30d')}: <strong>{trend.delta30dMb > 0 ? `+${trend.delta30dMb}` : trend.delta30dMb} MB</strong>
                                    </span>
                                )}
                                <span>
                                    {t('system_health.trend_runway_prefix')}:{' '}
                                    <strong>
                                        {trend.estimatedMonthsToWarning !== null
                                            ? `~${trend.estimatedMonthsToWarning} ${t('system_health.trend_months')}`
                                            : t('system_health.trend_stable')}
                                    </strong>
                                </span>
                            </div>
                        )}
                    </div>
                )}

                {/* Spend Cap Educational Note */}
                <div className="bg-blue-50/60 dark:bg-blue-950/30 border border-blue-100 dark:border-blue-900 rounded-lg p-3 text-xs text-blue-900 dark:text-blue-300 flex items-start gap-2.5">
                    <Info size={16} className="text-blue-600 shrink-0 mt-0.5" />
                    <div>
                        <strong>{t('system_health.notice_spend_cap_title')}</strong>
                        <p className="mt-0.5 leading-relaxed text-blue-800/90 dark:text-blue-300/90">
                            {t('system_health.notice_spend_cap_desc')}
                        </p>
                    </div>
                </div>
            </div>

            {/* Card 2: Supabase Storage (Archivos y Fotos — 100 GB) */}
            {sb && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <FolderOpen className="text-sky-600" size={20} />
                            <h2 className="text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                                {t('system_health.card_file_storage_title')}
                            </h2>
                            {sb.fromCache && (
                                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                    {t('system_health.storage_cached_badge')}
                                </span>
                            )}
                        </div>
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                            <strong className="text-slate-900 dark:text-white">{sb.totalGb} GB</strong> / {sb.maxStorageGb} GB ({sb.usagePercent}%) • {sb.totalFiles.toLocaleString()} {t('system_health.storage_files_count')}
                        </span>
                    </div>

                    <div className="space-y-1.5">
                        <div className="relative w-full bg-slate-100 dark:bg-slate-800 rounded-full h-3.5 overflow-hidden border border-slate-200 dark:border-slate-700">
                            <div
                                className={`h-full transition-all duration-500 rounded-full ${sb.usagePercent > 85 ? 'bg-red-500' : sb.usagePercent > 70 ? 'bg-amber-500' : 'bg-sky-500'}`}
                                style={{ width: `${Math.min(sb.usagePercent, 100)}%` }}
                            />
                        </div>
                        <div className="flex justify-between text-[11px] text-slate-500 dark:text-slate-400 px-0.5">
                            <span>0 GB</span>
                            <span className="text-amber-600 dark:text-amber-400 font-semibold">{t('system_health.storage_warning_75')}</span>
                            <span className="text-red-600 dark:text-red-400 font-semibold">{t('system_health.storage_critical_90')}</span>
                            <span className="font-bold text-slate-800 dark:text-slate-200">100 GB</span>
                        </div>
                    </div>

                    {sb.buckets && sb.buckets.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 pt-1">
                            {sb.buckets.slice(0, 6).map((b) => (
                                <div key={b.bucketId} className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700">
                                    <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate" title={b.bucketId}>{b.bucketId}</div>
                                    <div className="text-sm font-extrabold text-slate-900 dark:text-white mt-0.5">{b.sizeGb} GB</div>
                                    <div className="text-[10px] text-slate-500 dark:text-slate-400">{b.files.toLocaleString()} {t('system_health.storage_files_count')}</div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* Card 3: Motor PostgreSQL (Conexiones, Cache Hit Ratio, Uptime, Consultas Lentas) */}
            {dm && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
                            <Cpu size={18} className="text-indigo-600" />
                            <span>{t('system_health.card_pg_engine_title')}</span>
                        </h3>
                        {dm.restartedSinceLastCheck && (
                            <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300 border border-red-200">
                                {t('system_health.pg_restarted_badge')}
                            </span>
                        )}
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                            <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.pg_connections')}</div>
                            <div className={`text-base font-extrabold mt-0.5 ${dm.connectionUsagePct >= 75 ? 'text-amber-600' : 'text-slate-900 dark:text-white'}`}>
                                {dm.totalConnections} / {dm.maxConnections}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">{dm.connectionUsagePct}%</div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                            <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.pg_cache_hit')}</div>
                            <div className={`text-base font-extrabold mt-0.5 ${dm.cacheHitRatioPct < 95 ? 'text-amber-600' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                {dm.cacheHitRatioPct}%
                            </div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                            <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.pg_uptime')}</div>
                            <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">{dm.uptimeHours} h</div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                            <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.pg_slow_queries')}</div>
                            <div className={`text-base font-extrabold mt-0.5 ${dm.longRunningQueries15s >= 2 ? 'text-red-600' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                {dm.longRunningQueries15s}
                            </div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                            <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.pg_lock_waits')}</div>
                            <div className={`text-base font-extrabold mt-0.5 ${dm.lockWaits >= 3 ? 'text-amber-600' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                {dm.lockWaits}
                            </div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-center">
                            <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">{t('system_health.pg_deadlocks')}</div>
                            <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">{dm.deadlocks ?? 0}</div>
                        </div>
                    </div>
                </div>
            )}

            {/* Card 4: Rendimiento & Disponibilidad en Vivo (4 tarjetas) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex items-center gap-3.5">
                    <div className="p-2.5 bg-blue-50 dark:bg-blue-950 text-blue-600 rounded-lg">
                        <Database size={22} />
                    </div>
                    <div>
                        <div className="text-[11px] font-bold uppercase text-slate-500 dark:text-slate-400">
                            {t('system_health.db_latency')}
                        </div>
                        <div className={`text-lg font-extrabold mt-0.5 ${report.databaseLatencyMs > 2000 ? 'text-red-600' : 'text-slate-900 dark:text-white'}`}>
                            {report.databaseLatencyMs} ms
                        </div>
                    </div>
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex items-center gap-3.5">
                    <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950 text-emerald-600 rounded-lg">
                        <Server size={22} />
                    </div>
                    <div>
                        <div className="text-[11px] font-bold uppercase text-slate-500 dark:text-slate-400">
                            {t('system_health.vercel_status')}
                        </div>
                        <div className="text-lg font-extrabold text-slate-900 dark:text-white mt-0.5">
                            {report.vercelProduction.status === 200 ? '200 OK' : `HTTP ${report.vercelProduction.status}`}
                        </div>
                        <span className={`text-[11px] font-medium ${report.vercelProduction.isHealthy ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600'}`}>
                            ● {report.vercelProduction.latencyMs} ms
                        </span>
                    </div>
                </div>

                {report.publicWebsite && (
                    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex items-center gap-3.5">
                        <div className="p-2.5 bg-teal-50 dark:bg-teal-950 text-teal-600 rounded-lg">
                            <Globe size={22} />
                        </div>
                        <div>
                            <div className="text-[11px] font-bold uppercase text-slate-500 dark:text-slate-400">
                                {t('system_health.public_site_status')}
                            </div>
                            <div className="text-lg font-extrabold text-slate-900 dark:text-white mt-0.5">
                                {report.publicWebsite.isHealthy ? `${report.publicWebsite.status} OK` : `HTTP ${report.publicWebsite.status}`}
                            </div>
                            <span className={`text-[11px] font-medium ${report.publicWebsite.isHealthy ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600'}`}>
                                ● {report.publicWebsite.latencyMs} ms
                            </span>
                        </div>
                    </div>
                )}

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex items-center gap-3.5">
                    <div className="p-2.5 bg-amber-50 dark:bg-amber-950 text-amber-600 rounded-lg">
                        <Flame size={22} />
                    </div>
                    <div className="min-w-0">
                        <div className="text-[11px] font-bold uppercase text-slate-500 dark:text-slate-400">
                            {t('system_health.toast_sync')}
                        </div>
                        <div className="text-lg font-extrabold text-slate-900 dark:text-white mt-0.5">
                            {report.toastSync.activeStoresToday} / {report.toastSync.expectedActiveStores ?? 15}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium truncate">
                            {report.toastSync.staleMinutes !== null && report.toastSync.staleMinutes !== undefined
                                ? `${t('system_health.toast_stale_prefix')} ${report.toastSync.staleMinutes} ${t('system_health.toast_stale_suffix')}`
                                : t('system_health.stores_synced')}
                        </div>
                        {report.toastSync.missingStoreNames && report.toastSync.missingStoreNames.length > 0 && (
                            <div className="text-[10px] text-amber-600 dark:text-amber-400 truncate" title={report.toastSync.missingStoreNames.join(', ')}>
                                {t('system_health.toast_missing_stores')}: {report.toastSync.missingStoreNames.join(', ')}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* Card 5: Top 6 Tablas Más Pesadas en MB Reales */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3">
                <h3 className="text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
                    <Activity size={18} className="text-blue-600" />
                    <span>{report.topTables && report.topTables.length > 0 ? t('system_health.card_top_tables_title') : t('system_health.card_tables_title')}</span>
                </h3>
                {report.topTables && report.topTables.length > 0 ? (
                    <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left border-collapse">
                            <thead>
                                <tr className="border-b border-slate-200 dark:border-slate-700 text-[11px] uppercase text-slate-500 dark:text-slate-400">
                                    <th className="py-2 pr-3 font-bold">{t('system_health.table_col_name')}</th>
                                    <th className="py-2 px-3 font-bold text-right">{t('system_health.table_col_size')}</th>
                                    <th className="py-2 px-3 font-bold text-right">{t('system_health.table_col_rows')}</th>
                                    <th className="py-2 pl-3 font-bold text-right">{t('system_health.table_col_pct')}</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                {report.topTables.map((tbl) => (
                                    <tr key={tbl.tableName} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                                        <td className="py-2 pr-3 font-mono font-medium text-slate-800 dark:text-slate-200">{tbl.tableName}</td>
                                        <td className="py-2 px-3 text-right font-bold text-slate-900 dark:text-white">{tbl.totalMb} MB</td>
                                        <td className="py-2 px-3 text-right text-slate-600 dark:text-slate-300">{tbl.approxRows.toLocaleString()}</td>
                                        <td className="py-2 pl-3 text-right text-slate-600 dark:text-slate-300">{tbl.pctOfDb}%</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">{t('system_health.meat_rows')}</div>
                            <div className="text-base font-bold text-slate-900 dark:text-white mt-0.5">
                                {report.storage.meatRows.toLocaleString()}
                            </div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">{t('system_health.sales_rows')}</div>
                            <div className="text-base font-bold text-slate-900 dark:text-white mt-0.5">
                                {report.storage.salesRows.toLocaleString()}
                            </div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">{t('system_health.schedules_rows')}</div>
                            <div className="text-base font-bold text-slate-900 dark:text-white mt-0.5">
                                {report.storage.schedulesRows.toLocaleString()}
                            </div>
                        </div>
                        <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">{t('system_health.pmix_rows')}</div>
                            <div className="text-base font-bold text-slate-900 dark:text-white mt-0.5">
                                {report.storage.pmixRows.toLocaleString()}
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* Card 6: Integraciones Clave */}
            {report.integrationsHealth && report.integrationsHealth.length > 0 && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3">
                    <h3 className="text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
                        <Link2 size={18} className="text-blue-600" />
                        <span>{t('system_health.card_integrations_title')}</span>
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                        {report.integrationsHealth.map((item) => (
                            <div key={item.serviceName} className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">{item.label}</div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                        {item.staleHours !== null
                                            ? `${t('system_health.integ_updated_ago')} ${item.staleHours} ${t('system_health.integ_hours_ago')}`
                                            : t('system_health.integ_no_data')}
                                    </div>
                                </div>
                                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${item.isStale ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'}`}>
                                    {item.isStale ? t('system_health.integ_stale_badge') : t('system_health.integ_ok_badge')}
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* Card 7: Plan de Acción y Diagnóstico */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-2">
                <h3 className="text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
                    <CheckCircle2 size={18} className="text-emerald-600" />
                    <span>{t('system_health.card_action_title')}</span>
                </h3>
                {report.recommendedAction ? (
                    <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg text-xs text-amber-900 dark:text-amber-300 font-medium">
                        🛠️ {stripStoreNumberTokensInText(report.recommendedAction)}
                    </div>
                ) : report.overallStatus === 'HEALTHY' ? (
                    <div className="p-3.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded-lg text-xs text-emerald-900 dark:text-emerald-300 font-medium">
                        ✅ {t('system_health.healthy_message')}
                    </div>
                ) : (
                    <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg text-xs text-amber-900 dark:text-amber-300 font-medium">
                        ⚠️ {t('system_health.healthy_with_alerts_fallback')}
                    </div>
                )}
            </div>
        </div>
    )
}

export default function SystemHealthPage() {
    return (
        <ProtectedRoute allowedRoles={['admin']}>
            <SystemHealthContent />
        </ProtectedRoute>
    )
}
