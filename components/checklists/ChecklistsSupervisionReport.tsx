'use client'

/**
 * @module components/checklists/ChecklistsSupervisionReport
 * @description Reporte operativo de supervisión e impresión (Letter Landscape) para los **6 checklists de asistente**
 *              de Tacos Gavilan (`apertura`, `daily`, `temperaturas`, `recorrido`, `sobrante`, `cierre`).
 * @businessRules
 * - Identidad visual Gavilán Heritage 1992 (`/logo.png`, franja `#B91C1C → #C98A1A → #B91C1C`,
 *   marfil `#FAF8F4`, blanco `#FFFFFF`, piedra `#E7E2D8`, tinta `#1C1917`, compatibilidad total `dark:*`).
 * - Nombres de sucursal siempre limpios sin `#` y ordenados A–Z (`lib/store-display.ts`).
 * - Rango acotado estrictamente a `maxDays <= 31` días; detalle profundo de hallazgos (`includeDetails=1`)
 *   exclusivamente para **1 sucursal y `<= 7` días**.
 * - Exportación CSV con UTF-8 BOM, escape RFC 4180 y neutralización contra inyección de fórmulas (`=+-@\t\r`).
 * - Impresión oficial limpia (`window.print()`) en Letter Landscape (`.tg-checklists-report-root`) con encabezado
 *   Tacos Gavilan, filtros aplicados, KPIs, pestaña activa y líneas de firma Manager / Supervisor.
 * - Detalle bajo demanda: al hacer clic en cualquier registro o celda llena se consulta **solo ese `id`** con
 *   columnas escalares explícitas y se abre `ChecklistReviewModal`.
 * - Zona horaria estricta `America/Los_Angeles` (`06:00 AM–05:59 AM`, turno PM `17:00`).
 * @dataFlow
 * - `GET /api/checklists/supervision-report` (`Bearer` + `credentials: 'include'` + `AbortController`)
 *   -> KPIs + Tab `Cumplimiento` (matriz multi-tienda o diario AM/PM) / Tab `Registros` / Tab `Hallazgos`
 *   -> CSV / Print PDF / `ChecklistReviewModal`.
 * @notes
 * - [2026-12-29] Creado para supervisiones y auditorías operativas (NO confundir con el reporte mensual de horas).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
    AlertTriangle,
    CalendarDays,
    CheckCircle2,
    ChevronLeft,
    Clock,
    Download,
    Eye,
    FileSpreadsheet,
    Loader2,
    Printer,
    RotateCcw,
    Search,
    Table2,
} from 'lucide-react'
import { useAuth } from '@/components/ProtectedRoute'
import { useLanguage } from '@/lib/i18n'
import { getSupabaseClient } from '@/lib/supabase'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { getBusinessDateISO } from '@/lib/checklistPermissions'
import { shiftIsoDateDays } from '@/lib/inspection-helpers'
import { formatTempTime12h, getWeekStartMondayISO } from '@/lib/temperature-helpers'
import ChecklistReviewModal from '@/components/ChecklistReviewModal'
import SurpriseLoader from '@/components/SurpriseLoader'

type ChecklistTypeKey = 'apertura' | 'daily' | 'temperaturas' | 'recorrido' | 'sobrante' | 'cierre'
type ReportTab = 'compliance' | 'logs' | 'findings'

const ALL_TYPES: readonly ChecklistTypeKey[] = [
    'apertura',
    'daily',
    'temperaturas',
    'recorrido',
    'sobrante',
    'cierre',
]

const TYPE_I18N_KEY: Readonly<Record<ChecklistTypeKey, string>> = {
    apertura: 'checklists.opening',
    daily: 'checklists.daily',
    temperaturas: 'checklists.temps',
    recorrido: 'checklists.tour',
    sobrante: 'checklists.leftover',
    cierre: 'checklists.closing',
}

interface AllowedStore {
    id: number
    name: string
    code: string
}

interface TypeSummary {
    count: number
    expected: number
    avgScore: number | null
    alerts: number
    lastDate: string | null
}

interface StoreMatrixRow {
    storeId: number
    storeName: string
    storeCode: string
    totalLogs: number
    expectedLogs: number
    coveragePct: number
    avgScore: number | null
    alertCount: number
    pendingCount: number
    byType: Record<ChecklistTypeKey, TypeSummary>
}

interface DaySlotCell {
    id: number
    score: number | null
    status: string
    userName: string
    startTime: string | null
    endTime: string | null
    count: number
}

interface DayMatrixRow {
    date: string
    slots: Record<ChecklistTypeKey, { AM: DaySlotCell | null; PM: DaySlotCell | null }>
}

interface ReportLogRow {
    id: number
    store_id: number
    store_name: string
    user_id: number | null
    user_name: string
    checklist_type: string
    checklist_date: string
    shift: string | null
    start_time: string | null
    end_time: string | null
    duration_min: number | null
    score: number | null
    comments: string | null
    estatus_manager: string
    estatus_supervisor: string
    estatus_admin: string
    created_at: string | null
    is_overdue: boolean
    duplicate_count?: number
}

interface ReportFinding {
    checklistId: number
    checklistDate: string
    shift: string | null
    checklistType: string
    userName: string
    score: number | null
    sectionTitle: string
    itemLabel: string
    valueDisplay: string
    threshold?: string
    note?: string
    severity: 'high' | 'medium'
}

interface SupervisionReportResponse {
    meta: {
        startDate: string
        endDate: string
        days: number
        expectedDaysElapsed: number
        scopeStoreIds: number[]
        allowedStores: AllowedStore[]
        truncated: boolean
        hasDetails: boolean
    }
    kpis: {
        totalLogs: number
        expectedLogs: number
        coveragePct: number
        avgScore: number | null
        alertCount: number
        lowScoreCount: number
        pendingReviewCount: number
        overdueCount: number
        approvedCount: number
        rejectedCount: number
        missingSlotsCount: number
    }
    byStore: StoreMatrixRow[]
    byDay: DayMatrixRow[]
    rows: ReportLogRow[]
    findings?: ReportFinding[]
}

const SINGLE_DETAIL_COLUMNS =
    'id, store_id, user_id, user_name, created_by, checklist_type, checklist_date, shift, start_time, end_time, answers, score, comments, photos, photo_urls, estatus_manager, estatus_supervisor, estatus_admin, created_at, stores(name, code), users!user_id(full_name)'

function buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    if (typeof window !== 'undefined') {
        const token = window.localStorage.getItem('teg_token')
        if (token) headers['Authorization'] = `Bearer ${token}`
    }
    return headers
}

/** Calcula días inclusivos entre dos fechas ISO `YYYY-MM-DD`. */
function calcInclusiveDays(startIso: string, endIso: string): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startIso) || !/^\d{4}-\d{2}-\d{2}$/.test(endIso)) return 0
    const s = Date.parse(`${startIso}T12:00:00Z`)
    const e = Date.parse(`${endIso}T12:00:00Z`)
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return 0
    return Math.round((e - s) / 86_400_000) + 1
}

/** Neutraliza fórmulas peligrosas (CSV Injection) y escapa RFC 4180. */
function escapeCsvCell(raw: unknown): string {
    let str = raw === null || raw === undefined ? '' : String(raw)
    if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`
    }
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`
    }
    return str
}

function getEffectiveStatus(row: {
    estatus_manager?: string | null
    estatus_supervisor?: string | null
    estatus_admin?: string | null
}): string {
    const adm = (row.estatus_admin || '').toLowerCase().trim()
    const sup = (row.estatus_supervisor || '').toLowerCase().trim()
    const mgr = (row.estatus_manager || '').toLowerCase().trim()
    if (adm && adm !== 'pendiente') return adm
    if (sup && sup !== 'pendiente') return sup
    return mgr || 'pendiente'
}

function getStatusBadgeClasses(status: string): string {
    const s = (status || '').toLowerCase().trim()
    if (s === 'aprobado' || s === 'verified' || s === 'auto_approved') {
        return 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
    }
    if (s === 'rechazado' || s === 'corregir') {
        return 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800'
    }
    if (s === 'cerrado' || s === 'closed') {
        return 'bg-stone-100 text-stone-700 border-stone-300 dark:bg-stone-800 dark:text-stone-300 dark:border-stone-700'
    }
    return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
}

function getScoreTextClass(score: number | null): string {
    if (score === null || score === undefined) return 'text-stone-400 dark:text-stone-500'
    if (score >= 95) return 'text-emerald-700 dark:text-emerald-400'
    if (score >= 70) return 'text-amber-700 dark:text-amber-400'
    return 'text-red-700 dark:text-red-400'
}

export default function ChecklistsSupervisionReport() {
    const router = useRouter()
    const { user } = useAuth()
    const { t, language } = useLanguage()
    const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

    const todayISO = useMemo(() => getBusinessDateISO(), [])
    const defaultStartISO = useMemo(() => getWeekStartMondayISO(todayISO), [todayISO])

    // Filters
    const [startDate, setStartDate] = useState<string>(defaultStartISO)
    const [endDate, setEndDate] = useState<string>(todayISO)
    const [storeId, setStoreId] = useState<string>('all')
    const [typeFilter, setTypeFilter] = useState<string>('all')
    const [shiftFilter, setShiftFilter] = useState<string>('all')
    const [statusFilter, setStatusFilter] = useState<string>('all')
    const [searchQuery, setSearchQuery] = useState<string>('')
    const [activeTab, setActiveTab] = useState<ReportTab>('compliance')

    // Data states
    const [report, setReport] = useState<SupervisionReportResponse | null>(null)
    const [loading, setLoading] = useState<boolean>(true)
    const [loadingDetails, setLoadingDetails] = useState<boolean>(false)
    const [errorMsg, setErrorMsg] = useState<string | null>(null)

    // Modal state (on-demand single-row explicit scalar fetch)
    const [modalRecord, setModalRecord] = useState<any>(null)
    const [modalOpen, setModalOpen] = useState<boolean>(false)
    const [modalLoadingId, setModalLoadingId] = useState<number | null>(null)

    const abortRef = useRef<AbortController | null>(null)
    const detailsAbortRef = useRef<AbortController | null>(null)
    const autoDetailsKeyRef = useRef<string | null>(null)

    const filterSignature = `${startDate}|${endDate}|${storeId}|${typeFilter}|${shiftFilter}|${statusFilter}`

    const daysCount = useMemo(() => calcInclusiveDays(startDate, endDate), [startDate, endDate])
    const isRangeValid = daysCount >= 1 && daysCount <= 31

    const canFetchDetails = useMemo(() => {
        const effectiveSingleStore =
            storeId !== 'all' || (report?.meta?.allowedStores?.length === 1)
        return effectiveSingleStore && daysCount >= 1 && daysCount <= 7
    }, [storeId, report?.meta?.allowedStores?.length, daysCount])

    const fetchReport = useCallback(
        async (withDetails = false) => {
            if (!isRangeValid) {
                setErrorMsg(t('checklist_reports.max_days_hint'))
                setLoading(false)
                return
            }

            if (withDetails) {
                detailsAbortRef.current?.abort()
                const ctrl = new AbortController()
                detailsAbortRef.current = ctrl
                setLoadingDetails(true)
            } else {
                abortRef.current?.abort()
                const ctrl = new AbortController()
                abortRef.current = ctrl
                setLoading(true)
            }
            setErrorMsg(null)

            const ctrl = withDetails ? detailsAbortRef.current : abortRef.current
            try {
                const params = new URLSearchParams({
                    startDate,
                    endDate,
                    storeId,
                    type: typeFilter,
                    shift: shiftFilter,
                    status: statusFilter,
                })
                if (withDetails) params.set('includeDetails', '1')

                const res = await fetch(`/api/checklists/supervision-report?${params.toString()}`, {
                    method: 'GET',
                    headers: buildAuthHeaders(),
                    credentials: 'include',
                    cache: 'no-store',
                    signal: ctrl?.signal,
                })

                const json = await res.json().catch(() => ({}))
                if (!res.ok) {
                    throw new Error(json?.error || `HTTP ${res.status}`)
                }

                setReport(json as SupervisionReportResponse)
                // If user has access to only 1 store, reflect it cleanly in the filter
                if (
                    storeId === 'all' &&
                    Array.isArray(json?.meta?.allowedStores) &&
                    json.meta.allowedStores.length === 1
                ) {
                    setStoreId(String(json.meta.allowedStores[0].id))
                }
            } catch (err: any) {
                if (err?.name === 'AbortError') return
                console.error('[ChecklistsSupervisionReport] Fetch error:', err)
                setErrorMsg(err?.message || t('checklist_reports.load_error'))
            } finally {
                if (withDetails) setLoadingDetails(false)
                else setLoading(false)
            }
        },
        [startDate, endDate, storeId, typeFilter, shiftFilter, statusFilter, isRangeValid, t]
    )

    useEffect(() => {
        if (!user) return
        fetchReport(false)
        return () => {
            abortRef.current?.abort()
            detailsAbortRef.current?.abort()
        }
    }, [user, fetchReport])

    // Auto-load parsed findings at most ONCE per filter combination (prevents retry-piling on errors)
    useEffect(() => {
        if (
            activeTab === 'findings' &&
            report &&
            canFetchDetails &&
            !report.meta.hasDetails &&
            !loadingDetails &&
            !loading &&
            autoDetailsKeyRef.current !== filterSignature
        ) {
            autoDetailsKeyRef.current = filterSignature
            fetchReport(true)
        }
    }, [activeTab, report, canFetchDetails, loadingDetails, loading, filterSignature, fetchReport])

    // Preset handlers (always clamped <= 31 days)
    const applyPreset = (preset: 'today' | 'this_week' | 'last_week' | 'this_month') => {
        if (preset === 'today') {
            setStartDate(todayISO)
            setEndDate(todayISO)
        } else if (preset === 'this_week') {
            setStartDate(getWeekStartMondayISO(todayISO))
            setEndDate(todayISO)
        } else if (preset === 'last_week') {
            const thisMon = getWeekStartMondayISO(todayISO)
            const prevMon = shiftIsoDateDays(thisMon, -7)
            setStartDate(prevMon)
            setEndDate(shiftIsoDateDays(prevMon, 6))
        } else {
            const monthStart = `${todayISO.slice(0, 7)}-01`
            const diffDays = calcInclusiveDays(monthStart, todayISO)
            setStartDate(diffDays > 31 ? shiftIsoDateDays(todayISO, -30) : monthStart)
            setEndDate(todayISO)
        }
    }

    const sortedAllowedStores = useMemo(
        () => sortStoresAlphabetically(report?.meta?.allowedStores || [], s => s.name),
        [report?.meta?.allowedStores]
    )

    const typeLabel = useCallback(
        (key: string) => {
            const k = TYPE_I18N_KEY[key as ChecklistTypeKey]
            return k ? t(k) : key
        },
        [t]
    )

    const statusLabel = useCallback(
        (st: string) => {
            const s = (st || '').toLowerCase().trim()
            if (s === 'aprobado') return t('status.aprobado')
            if (s === 'rechazado') return t('status.rechazado')
            if (s === 'cerrado' || s === 'closed') return t('status.closed')
            return t('status.pendiente')
        },
        [t]
    )

    // Client-side quick search over fetched rows
    const filteredRows = useMemo(() => {
        const list = report?.rows || []
        const q = searchQuery.trim().toLowerCase()
        if (!q) return list
        return list.filter(r => {
            const hay = `${r.user_name} ${formatStoreDisplayName(r.store_name)} ${r.comments || ''} ${r.checklist_type} ${r.checklist_date}`.toLowerCase()
            return hay.includes(q)
        })
    }, [report?.rows, searchQuery])

    const alertSummaryRows = useMemo(
        () =>
            filteredRows.filter(r => {
                const eff = getEffectiveStatus(r)
                return (
                    r.is_overdue ||
                    (r.score !== null && r.score < 100) ||
                    eff === 'rechazado'
                )
            }),
        [filteredRows]
    )

    // Open single checklist in ChecklistReviewModal (explicit columns ONLY on demand!)
    const handleOpenChecklist = useCallback(async (checklistId: number) => {
        setModalLoadingId(checklistId)
        try {
            const supabase = await getSupabaseClient()
            const { data, error } = await supabase
                .from('assistant_checklists')
                .select(SINGLE_DETAIL_COLUMNS)
                .eq('id', checklistId)
                .single()
            if (error || !data) throw error || new Error('Record not found')
            const row = data as Record<string, any>
            const formatted = {
                ...row,
                store_name: formatStoreDisplayName(row.stores?.name || ''),
                user_real_name: row.users?.full_name || row.user_name || row.created_by,
            }
            setModalRecord(formatted)
            setModalOpen(true)
        } catch (err: any) {
            console.error('[ChecklistsSupervisionReport] Detail fetch error:', err)
            setErrorMsg(err?.message || t('checklist_reports.load_error'))
        } finally {
            setModalLoadingId(null)
        }
    }, [t])

    // Safe CSV Export (UTF-8 BOM + RFC 4180 + formula injection guard)
    const handleExportCsv = () => {
        const rows = filteredRows
        const headers = [
            t('checklist_reports.col_date'),
            t('checklist_reports.col_shift'),
            t('checklist_reports.col_store'),
            t('checklist_reports.col_type'),
            t('checklist_reports.col_user'),
            t('checklist_reports.col_time'),
            t('checklist_reports.col_duration'),
            t('checklist_reports.col_score'),
            t('checklist_reports.col_status'),
            t('checklist_reports.overdue_badge'),
        ]
        const lines = [
            headers.map(escapeCsvCell).join(','),
            ...rows.map(r =>
                [
                    r.checklist_date,
                    r.shift || '',
                    formatStoreDisplayName(r.store_name),
                    typeLabel(r.checklist_type),
                    r.user_name,
                    formatTempTime12h(r.end_time || r.start_time),
                    r.duration_min !== null ? `${r.duration_min} ${t('checklist_reports.min_label')}` : '',
                    r.score !== null ? `${r.score}%` : '',
                    statusLabel(getEffectiveStatus(r)),
                    r.is_overdue ? 'YES' : 'NO',
                ]
                    .map(escapeCsvCell)
                    .join(',')
            ),
        ]

        const csvContent = `\uFEFF${lines.join('\r\n')}`
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `tacos-gavilan-checklists-${startDate}_${endDate}.csv`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
    }

    const handlePrint = () => {
        if (typeof window !== 'undefined') window.print()
    }

    const activeStoreName = useMemo(() => {
        if (storeId === 'all') return t('checklist_reports.all_stores')
        const found = sortedAllowedStores.find(s => String(s.id) === String(storeId))
        return found ? formatStoreDisplayName(found.name) : storeId
    }, [storeId, sortedAllowedStores, t])

    const printedAt = useMemo(() => {
        try {
            return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-MX', {
                timeZone: 'America/Los_Angeles',
                dateStyle: 'medium',
                timeStyle: 'short',
            }).format(new Date())
        } catch {
            return todayISO
        }
    }, [lang, todayISO])

    const visibleTypes: ChecklistTypeKey[] = useMemo(() => {
        if (typeFilter !== 'all' && ALL_TYPES.includes(typeFilter as ChecklistTypeKey)) {
            return [typeFilter as ChecklistTypeKey]
        }
        return [...ALL_TYPES]
    }, [typeFilter])

    const showDayMatrix = useMemo(() => {
        if (!report) return false
        return (storeId !== 'all' || report.byStore.length === 1) && report.byDay.length > 0
    }, [report, storeId])

    const formatDayShort = (iso: string) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
        if (!m) return iso
        const utcNoon = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0))
        return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-MX', {
            timeZone: 'UTC',
            weekday: 'short',
            day: '2-digit',
            month: 'short',
        })
            .format(utcNoon)
            .replace(/\./g, '')
    }

    return (
        <div className="max-w-7xl mx-auto space-y-4 pb-16 print:max-w-none print:pb-0 tg-checklists-report-root">
            {/* PRINT-ONLY OFFICIAL HEADER */}
            <div className="hidden print:flex items-center justify-between border-b-2 border-[#B91C1C] pb-2 mb-3">
                <div className="flex items-center gap-3">
                    <img src="/logo.png" alt="Tacos Gavilan" className="w-11 h-11 object-contain" />
                    <div>
                        <div className="text-[10px] font-black uppercase tracking-[0.18em] text-[#B91C1C]">
                            {t('checklist_reports.brand_eyebrow')}
                        </div>
                        <h2 className="text-base font-black text-stone-900 leading-tight">
                            {t('checklist_reports.title')} — {activeStoreName}
                        </h2>
                        <div className="text-[10px] text-stone-600">
                            {t('checklist_reports.filters_applied')}: {startDate} → {endDate} ·{' '}
                            {typeFilter === 'all' ? t('checklist_reports.all_types') : typeLabel(typeFilter)} ·{' '}
                            {shiftFilter === 'all' ? t('checklist_reports.all_shifts') : shiftFilter}
                        </div>
                    </div>
                </div>
                <div className="text-right text-[10px] text-stone-600">
                    <div className="font-bold text-stone-900">
                        {activeTab === 'compliance'
                            ? t('checklist_reports.tab_compliance')
                            : activeTab === 'logs'
                              ? t('checklist_reports.tab_logs')
                              : t('checklist_reports.tab_findings')}
                    </div>
                    <div>
                        {t('checklist_reports.printed_on')}: {printedAt}
                    </div>
                </div>
            </div>

            {/* SCREEN HEADER (Heritage 1992) */}
            <header className="print:hidden relative overflow-hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs">
                <div
                    aria-hidden="true"
                    className="h-1 w-full bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                />
                <div className="px-4 py-3.5 sm:px-5 sm:py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <button
                            type="button"
                            onClick={() => router.push('/checklists')}
                            aria-label={t('checklist_reports.back_checklists')}
                            className="w-9 h-9 rounded-xl border border-[#E7E2D8] dark:border-stone-700 bg-[#FAF8F4] dark:bg-stone-950 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center justify-center text-stone-700 dark:text-stone-200 shrink-0 transition-colors cursor-pointer"
                        >
                            <ChevronLeft size={19} />
                        </button>
                        <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-white border-2 border-[#B91C1C] p-1 shadow-xs shrink-0 flex items-center justify-center">
                            <img src="/logo.png" alt="Tacos Gavilan" className="w-full h-full object-contain" />
                        </div>
                        <div className="min-w-0 flex-1">
                            <span className="text-[10px] font-black uppercase tracking-[0.16em] text-[#B91C1C] dark:text-red-400">
                                {t('checklist_reports.brand_eyebrow')}
                            </span>
                            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-[#1C1917] dark:text-stone-100 truncate">
                                {t('checklist_reports.title')}
                            </h1>
                            <p className="text-xs text-stone-500 dark:text-stone-400 truncate">
                                {t('checklist_reports.subtitle')}
                            </p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <Link
                            href="/checklists/crear/temperaturas?view=weekly"
                            className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                            <Table2 size={14} />
                            <span>{t('checklist_reports.weekly_temps_link')}</span>
                        </Link>
                        <button
                            type="button"
                            onClick={handleExportCsv}
                            disabled={filteredRows.length === 0}
                            className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 disabled:opacity-45 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                        >
                            <Download size={14} />
                            <span>{t('checklist_reports.export_csv')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={handlePrint}
                            disabled={!report}
                            className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] disabled:opacity-45 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-xs whitespace-nowrap cursor-pointer"
                        >
                            <Printer size={14} />
                            <span>{t('checklist_reports.print_pdf')}</span>
                        </button>
                    </div>
                </div>
            </header>

            {/* FILTERS BAR (hidden on print) */}
            <section className="print:hidden bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-3.5 sm:p-4 shadow-2xs space-y-3">
                {/* Quick Date Presets + Search */}
                <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2.5">
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
                        {(
                            [
                                { id: 'today', label: t('checklist_reports.preset_today') },
                                { id: 'this_week', label: t('checklist_reports.preset_this_week') },
                                { id: 'last_week', label: t('checklist_reports.preset_last_week') },
                                { id: 'this_month', label: t('checklist_reports.preset_this_month') },
                            ] as const
                        ).map(p => (
                            <button
                                key={p.id}
                                type="button"
                                onClick={() => applyPreset(p.id)}
                                className="shrink-0 min-h-[34px] px-3 py-1 rounded-full bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors cursor-pointer whitespace-nowrap"
                            >
                                {p.label}
                            </button>
                        ))}
                        <span className="shrink-0 text-[10px] font-semibold text-stone-400 dark:text-stone-500 pl-1 whitespace-nowrap">
                            {t('checklist_reports.max_days_hint')}
                        </span>
                    </div>

                    <div className="relative w-full md:w-64 shrink-0">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
                        <input
                            type="text"
                            value={searchQuery}
                            onChange={e => setSearchQuery(e.target.value)}
                            placeholder={t('checklist_reports.search_placeholder')}
                            className="w-full min-h-[36px] pl-8 pr-3 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-medium text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15"
                        />
                    </div>
                </div>

                {/* Filter Selects Grid (strictly light controls in light mode) */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                    <div className="space-y-1">
                        <label className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('checklist_reports.date_from')}
                        </label>
                        <input
                            type="date"
                            value={startDate}
                            onChange={e => setStartDate(e.target.value)}
                            className="w-full min-h-[38px] px-2.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C]"
                        />
                    </div>
                    <div className="space-y-1">
                        <label className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('checklist_reports.date_to')}
                        </label>
                        <input
                            type="date"
                            value={endDate}
                            onChange={e => setEndDate(e.target.value)}
                            className="w-full min-h-[38px] px-2.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C]"
                        />
                    </div>
                    <div className="space-y-1">
                        <label className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('checklist_reports.store_label')}
                        </label>
                        <select
                            value={storeId}
                            onChange={e => setStoreId(e.target.value)}
                            className="w-full min-h-[38px] px-2.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C]"
                        >
                            {sortedAllowedStores.length > 1 && (
                                <option value="all">{t('checklist_reports.all_stores')}</option>
                            )}
                            {sortedAllowedStores.map(s => (
                                <option key={s.id} value={String(s.id)}>
                                    {formatStoreDisplayName(s.name)}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div className="space-y-1">
                        <label className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('checklist_reports.type_label')}
                        </label>
                        <select
                            value={typeFilter}
                            onChange={e => setTypeFilter(e.target.value)}
                            className="w-full min-h-[38px] px-2.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C]"
                        >
                            <option value="all">{t('checklist_reports.all_types')}</option>
                            {ALL_TYPES.map(tp => (
                                <option key={tp} value={tp}>
                                    {typeLabel(tp)}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div className="space-y-1">
                        <label className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('checklist_reports.shift_label')}
                        </label>
                        <select
                            value={shiftFilter}
                            onChange={e => setShiftFilter(e.target.value)}
                            className="w-full min-h-[38px] px-2.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C]"
                        >
                            <option value="all">{t('checklist_reports.all_shifts')}</option>
                            <option value="AM">AM</option>
                            <option value="PM">PM</option>
                        </select>
                    </div>
                    <div className="space-y-1">
                        <label className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('checklist_reports.status_label')}
                        </label>
                        <select
                            value={statusFilter}
                            onChange={e => setStatusFilter(e.target.value)}
                            className="w-full min-h-[38px] px-2.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C]"
                        >
                            <option value="all">{t('checklist_reports.all_status')}</option>
                            <option value="pendiente">{t('status.pendiente')}</option>
                            <option value="aprobado">{t('status.aprobado')}</option>
                            <option value="rechazado">{t('status.rechazado')}</option>
                            <option value="cerrado">{t('status.closed')}</option>
                        </select>
                    </div>
                </div>
            </section>

            {/* ERROR BANNER */}
            {errorMsg && (
                <div
                    role="alert"
                    className="print:hidden rounded-2xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
                >
                    <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-red-800 dark:text-red-200">
                        <AlertTriangle size={16} className="shrink-0" />
                        <span>{errorMsg}</span>
                    </div>
                    {isRangeValid && (
                        <button
                            type="button"
                            onClick={() => fetchReport(false)}
                            className="shrink-0 min-h-[34px] px-3 py-1 rounded-xl bg-white dark:bg-stone-900 border border-red-300 dark:border-red-700 text-xs font-bold text-red-700 dark:text-red-300 inline-flex items-center gap-1.5 cursor-pointer"
                        >
                            <RotateCcw size={13} />
                            <span>{t('checklist_reports.retry')}</span>
                        </button>
                    )}
                </div>
            )}

            {/* INITIAL LOADER */}
            {loading && !report ? (
                <div className="py-16">
                    <SurpriseLoader message={t('checklist_reports.loading')} />
                </div>
            ) : report ? (
                <div className="relative space-y-4">
                    {loading && (
                        <SurpriseLoader overlay message={t('checklist_reports.loading')} />
                    )}

                    {/* TRUNCATED WARNING */}
                    {report.meta.truncated && (
                        <div className="print:hidden rounded-2xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/35 px-4 py-2.5 text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                            <AlertTriangle size={14} className="shrink-0" />
                            <span>{t('checklist_reports.truncated_warning')}</span>
                        </div>
                    )}

                    {/* 6 HERITAGE KPI CARDS */}
                    <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 print:grid-cols-6 print:gap-1.5">
                        <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-[#B91C1C] p-3 print:p-2 print:rounded-lg">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                {t('checklist_reports.kpi_total')}
                            </div>
                            <div className="text-xl font-black tabular-nums text-[#1C1917] dark:text-stone-100 mt-0.5 print:text-base">
                                {report.kpis.totalLogs}
                                <span className="text-xs font-bold text-stone-400 ml-1">
                                    /{report.kpis.expectedLogs}
                                </span>
                            </div>
                        </div>

                        <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-emerald-600 p-3 print:p-2 print:rounded-lg">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                {t('checklist_reports.kpi_coverage')}
                            </div>
                            <div className="text-xl font-black tabular-nums text-emerald-700 dark:text-emerald-400 mt-0.5 print:text-base">
                                {report.kpis.coveragePct}%
                            </div>
                        </div>

                        <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-[#C98A1A] p-3 print:p-2 print:rounded-lg">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                {t('checklist_reports.kpi_avg_score')}
                            </div>
                            <div className={`text-xl font-black tabular-nums mt-0.5 print:text-base ${getScoreTextClass(report.kpis.avgScore)}`}>
                                {report.kpis.avgScore !== null ? `${report.kpis.avgScore}%` : '—'}
                            </div>
                        </div>

                        <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-red-500 p-3 print:p-2 print:rounded-lg">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                {t('checklist_reports.kpi_alerts')}
                            </div>
                            <div className={`text-xl font-black tabular-nums mt-0.5 print:text-base ${report.kpis.alertCount > 0 ? 'text-red-600 dark:text-red-400' : 'text-stone-400'}`}>
                                {report.kpis.alertCount}
                            </div>
                        </div>

                        <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-amber-500 p-3 print:p-2 print:rounded-lg">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                {t('checklist_reports.kpi_pending')}
                            </div>
                            <div className="flex items-baseline gap-1.5 mt-0.5">
                                <span className="text-xl font-black tabular-nums text-[#1C1917] dark:text-stone-100 print:text-base">
                                    {report.kpis.pendingReviewCount}
                                </span>
                                {report.kpis.overdueCount > 0 && (
                                    <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300 tabular-nums">
                                        {report.kpis.overdueCount} {t('checklist_reports.kpi_overdue')}
                                    </span>
                                )}
                            </div>
                        </div>

                        <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-stone-400 p-3 print:p-2 print:rounded-lg">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                {t('checklist_reports.kpi_missing')}
                            </div>
                            <div className="text-xl font-black tabular-nums text-stone-700 dark:text-stone-300 mt-0.5 print:text-base">
                                {report.kpis.missingSlotsCount}
                            </div>
                        </div>
                    </section>

                    {/* 3 TABS SWITCHER (hidden on print) */}
                    <div className="print:hidden flex items-center justify-between gap-2 flex-wrap">
                        <nav className="inline-flex items-center rounded-xl p-1 bg-[#F2EDE4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800">
                            {(
                                [
                                    { id: 'compliance', label: t('checklist_reports.tab_compliance') },
                                    { id: 'logs', label: `${t('checklist_reports.tab_logs')} (${filteredRows.length})` },
                                    {
                                        id: 'findings',
                                        label: `${t('checklist_reports.tab_findings')} (${
                                            report.meta.hasDetails
                                                ? (report.findings?.length ?? 0)
                                                : alertSummaryRows.length
                                        })`,
                                    },
                                ] as Array<{ id: ReportTab; label: string }>
                            ).map(tab => {
                                const isActive = activeTab === tab.id
                                return (
                                    <button
                                        key={tab.id}
                                        type="button"
                                        onClick={() => setActiveTab(tab.id)}
                                        className={`px-3 sm:px-4 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                                            isActive
                                                ? 'bg-[#B91C1C] text-white shadow-xs'
                                                : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100 hover:bg-white/60 dark:hover:bg-stone-800/60'
                                        }`}
                                    >
                                        {tab.label}
                                    </button>
                                )
                            })}
                        </nav>

                        <span className="text-[11px] font-bold text-stone-500 dark:text-stone-400 tabular-nums">
                            {t('checklist_reports.rows_shown').replace('{count}', String(filteredRows.length))}
                        </span>
                    </div>

                    {/* TAB 1: CUMPLIMIENTO (Multi-store matrix OR Single-store AM/PM day grid) */}
                    {activeTab === 'compliance' && (
                        <section className="space-y-3">
                            {!showDayMatrix ? (
                                /* MULTI-STORE MATRIX: Store x 6 Checklists */
                                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs print:rounded-none print:border-stone-400">
                                    <div className="px-4 py-2.5 bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between">
                                        <h2 className="text-xs font-black uppercase tracking-wider text-[#1C1917] dark:text-stone-100">
                                            {t('checklist_reports.matrix_store_title')}
                                        </h2>
                                    </div>

                                    {/* Mobile Cards */}
                                    <div className="lg:hidden print:hidden divide-y divide-stone-100 dark:divide-stone-800">
                                        {sortStoresAlphabetically(report.byStore, s => s.storeName).map(st => (
                                            <button
                                                key={st.storeId}
                                                type="button"
                                                onClick={() => setStoreId(String(st.storeId))}
                                                className="w-full text-left p-3.5 hover:bg-stone-50 dark:hover:bg-stone-800/50 space-y-2 cursor-pointer"
                                            >
                                                <div className="flex items-center justify-between gap-2">
                                                    <span className="text-sm font-black text-[#1C1917] dark:text-stone-100">
                                                        {formatStoreDisplayName(st.storeName)}
                                                    </span>
                                                    <span className={`text-xs font-black tabular-nums ${getScoreTextClass(st.avgScore)}`}>
                                                        {st.coveragePct}% · {st.avgScore !== null ? `${st.avgScore}%` : '—'}
                                                    </span>
                                                </div>
                                                <div className="grid grid-cols-3 gap-1.5">
                                                    {visibleTypes.map(tp => {
                                                        const cell = st.byType[tp]
                                                        return (
                                                            <div
                                                                key={tp}
                                                                className="rounded-lg bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 px-2 py-1 text-[10px]"
                                                            >
                                                                <div className="font-bold text-stone-500 truncate">
                                                                    {typeLabel(tp)}
                                                                </div>
                                                                <div className="font-black tabular-nums text-[#1C1917] dark:text-stone-100">
                                                                    {cell?.count ?? 0}/{cell?.expected ?? 0}
                                                                    {cell?.avgScore !== null && cell?.avgScore !== undefined
                                                                        ? ` · ${cell.avgScore}%`
                                                                        : ''}
                                                                </div>
                                                            </div>
                                                        )
                                                    })}
                                                </div>
                                            </button>
                                        ))}
                                    </div>

                                    {/* Desktop & Print Matrix Table */}
                                    <div className="hidden lg:block print:block overflow-x-auto print:overflow-visible">
                                        <table className="w-full border-collapse text-left">
                                            <thead>
                                                <tr className="bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 text-[10px] font-black uppercase tracking-wider text-stone-600 dark:text-stone-300">
                                                    <th className="px-3 py-2 border-r border-[#E7E2D8] dark:border-stone-800">
                                                        {t('checklist_reports.col_store')}
                                                    </th>
                                                    {visibleTypes.map(tp => (
                                                        <th key={tp} className="px-2 py-2 text-center border-r border-stone-200 dark:border-stone-800">
                                                            {typeLabel(tp)}
                                                        </th>
                                                    ))}
                                                    <th className="px-2 py-2 text-center border-r border-stone-200 dark:border-stone-800">
                                                        {t('checklist_reports.col_total')}
                                                    </th>
                                                    <th className="px-2 py-2 text-center">
                                                        {t('checklist_reports.kpi_avg_score')}
                                                    </th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                                                {sortStoresAlphabetically(report.byStore, s => s.storeName).map(st => (
                                                    <tr
                                                        key={st.storeId}
                                                        onClick={() => setStoreId(String(st.storeId))}
                                                        className="hover:bg-[#FAF8F4] dark:hover:bg-stone-800/40 cursor-pointer transition-colors"
                                                    >
                                                        <td className="px-3 py-2 text-xs font-bold text-[#1C1917] dark:text-stone-100 border-r border-[#E7E2D8] dark:border-stone-800 whitespace-nowrap">
                                                            {formatStoreDisplayName(st.storeName)}
                                                        </td>
                                                        {visibleTypes.map(tp => {
                                                            const cell = st.byType[tp]
                                                            const count = cell?.count ?? 0
                                                            const exp = cell?.expected ?? 0
                                                            const okFull = exp > 0 && count >= exp && (cell?.alerts ?? 0) === 0
                                                            return (
                                                                <td
                                                                    key={tp}
                                                                    className={`px-2 py-1.5 text-center border-r border-stone-100 dark:border-stone-800 tabular-nums ${
                                                                        count === 0
                                                                            ? 'text-stone-300 dark:text-stone-600'
                                                                            : okFull
                                                                              ? 'bg-emerald-50/40 dark:bg-emerald-950/20'
                                                                              : (cell?.alerts ?? 0) > 0
                                                                                ? 'bg-red-50/35 dark:bg-red-950/20'
                                                                                : ''
                                                                    }`}
                                                                >
                                                                    <div className="text-[11px] font-black text-[#1C1917] dark:text-stone-100">
                                                                        {count}/{exp}
                                                                    </div>
                                                                    {cell?.avgScore !== null && cell?.avgScore !== undefined && (
                                                                        <div className={`text-[10px] font-bold ${getScoreTextClass(cell.avgScore)}`}>
                                                                            {cell.avgScore}%
                                                                        </div>
                                                                    )}
                                                                </td>
                                                            )
                                                        })}
                                                        <td className="px-2 py-1.5 text-center border-r border-stone-100 dark:border-stone-800 text-xs font-black tabular-nums text-[#1C1917] dark:text-stone-100">
                                                            {st.coveragePct}%
                                                        </td>
                                                        <td className={`px-2 py-1.5 text-center text-xs font-black tabular-nums ${getScoreTextClass(st.avgScore)}`}>
                                                            {st.avgScore !== null ? `${st.avgScore}%` : '—'}
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            ) : (
                                /* SINGLE-STORE DAILY GRID: Day x 6 Checklists (AM / PM) */
                                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs print:rounded-none print:border-stone-400">
                                    <div className="px-4 py-2.5 bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between gap-2">
                                        <h2 className="text-xs font-black uppercase tracking-wider text-[#1C1917] dark:text-stone-100 flex items-center gap-1.5">
                                            <CalendarDays size={14} className="text-[#B91C1C]" />
                                            <span>
                                                {t('checklist_reports.matrix_day_title')} — {activeStoreName}
                                            </span>
                                        </h2>
                                    </div>

                                    {/* Mobile day cards */}
                                    <div className="lg:hidden print:hidden divide-y divide-stone-100 dark:divide-stone-800">
                                        {report.byDay.map(day => (
                                            <div key={day.date} className="p-3.5 space-y-2">
                                                <div className="text-xs font-black uppercase text-[#1C1917] dark:text-stone-100">
                                                    {formatDayShort(day.date)} · {day.date}
                                                </div>
                                                <div className="grid grid-cols-2 gap-1.5">
                                                    {visibleTypes.map(tp => {
                                                        const am = day.slots[tp]?.AM
                                                        const pm = day.slots[tp]?.PM
                                                        return (
                                                            <div
                                                                key={tp}
                                                                className="rounded-xl border border-[#E7E2D8] dark:border-stone-800 bg-[#FAF8F4] dark:bg-stone-950 p-2 space-y-1"
                                                            >
                                                                <div className="text-[10px] font-bold text-stone-500 truncate">
                                                                    {typeLabel(tp)}
                                                                </div>
                                                                <div className="grid grid-cols-2 gap-1">
                                                                    {(['AM', 'PM'] as const).map(sh => {
                                                                        const cell = sh === 'AM' ? am : pm
                                                                        if (!cell) {
                                                                            return (
                                                                                <span
                                                                                    key={sh}
                                                                                    className="text-center rounded py-0.5 text-[10px] text-stone-300 dark:text-stone-600 bg-white dark:bg-stone-900"
                                                                                >
                                                                                    {sh}: —
                                                                                </span>
                                                                            )
                                                                        }
                                                                        const isAlert = cell.score !== null && cell.score < 100
                                                                        return (
                                                                            <button
                                                                                key={sh}
                                                                                type="button"
                                                                                onClick={() => handleOpenChecklist(cell.id)}
                                                                                className={`rounded py-0.5 text-[10px] font-black tabular-nums cursor-pointer ${
                                                                                    isAlert
                                                                                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                                                                        : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                                                                }`}
                                                                            >
                                                                                {sh}: {cell.score ?? '—'}%
                                                                            </button>
                                                                        )
                                                                    })}
                                                                </div>
                                                            </div>
                                                        )
                                                    })}
                                                </div>
                                            </div>
                                        ))}
                                    </div>

                                    {/* Desktop & Print Day x 6 Grid */}
                                    <div className="hidden lg:block print:block overflow-x-auto print:overflow-visible">
                                        <table className="w-full border-collapse text-left">
                                            <thead>
                                                <tr className="bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 text-[10px] font-black uppercase tracking-wider text-stone-600 dark:text-stone-300">
                                                    <th rowSpan={2} className="px-3 py-2 border-r border-[#E7E2D8] dark:border-stone-800">
                                                        {t('checklist_reports.col_day')}
                                                    </th>
                                                    {visibleTypes.map(tp => (
                                                        <th
                                                            key={tp}
                                                            colSpan={2}
                                                            className="px-1 py-1.5 text-center border-r border-[#E7E2D8] dark:border-stone-800 last:border-r-0"
                                                        >
                                                            {typeLabel(tp)}
                                                        </th>
                                                    ))}
                                                </tr>
                                                <tr className="bg-stone-50 dark:bg-stone-900 border-b border-[#E7E2D8] dark:border-stone-800 text-[9px] font-bold text-stone-500">
                                                    {visibleTypes.map(tp => (
                                                        <React.Fragment key={`${tp}-sub`}>
                                                            <th className="px-1 py-1 text-center border-r border-stone-200 dark:border-stone-800">AM</th>
                                                            <th className="px-1 py-1 text-center border-r border-[#E7E2D8] dark:border-stone-800 last:border-r-0">PM</th>
                                                        </React.Fragment>
                                                    ))}
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                                                {report.byDay.map(day => (
                                                    <tr key={day.date} className="hover:bg-stone-50/50 dark:hover:bg-stone-800/30">
                                                        <td className="px-3 py-1.5 text-xs font-bold text-[#1C1917] dark:text-stone-100 border-r border-[#E7E2D8] dark:border-stone-800 whitespace-nowrap">
                                                            {formatDayShort(day.date)}{' '}
                                                            <span className="text-[10px] font-semibold text-stone-400 tabular-nums">
                                                                ({day.date.slice(5)})
                                                            </span>
                                                        </td>
                                                        {visibleTypes.map(tp =>
                                                            (['AM', 'PM'] as const).map(sh => {
                                                                const cell = day.slots[tp]?.[sh]
                                                                if (!cell) {
                                                                    return (
                                                                        <td
                                                                            key={`${tp}-${sh}`}
                                                                            className="px-1 py-1 text-center text-[10px] text-stone-300 dark:text-stone-700 border-r border-stone-100 dark:border-stone-800 last:border-r-0"
                                                                        >
                                                                            —
                                                                        </td>
                                                                    )
                                                                }
                                                                const isPerfect = cell.score !== null && cell.score >= 100
                                                                const isLow = cell.score !== null && cell.score < 70
                                                                return (
                                                                    <td
                                                                        key={`${tp}-${sh}`}
                                                                        className="px-0.5 py-0.5 text-center border-r border-stone-100 dark:border-stone-800 last:border-r-0"
                                                                    >
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => handleOpenChecklist(cell.id)}
                                                                            title={`${cell.userName} · ${formatTempTime12h(cell.endTime || cell.startTime)}`}
                                                                            className={`w-full rounded px-1 py-1 text-[10px] font-black tabular-nums cursor-pointer transition-colors ${
                                                                                isPerfect
                                                                                    ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300'
                                                                                    : isLow
                                                                                      ? 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-950/60 dark:text-red-300'
                                                                                      : 'bg-amber-50 text-amber-800 hover:bg-amber-100 dark:bg-amber-950/40 dark:text-amber-300'
                                                                            }`}
                                                                        >
                                                                            {cell.score ?? '—'}%
                                                                            {cell.count > 1 && (
                                                                                <sup className="ml-0.5 text-[8px] font-black">
                                                                                    ×{cell.count}
                                                                                </sup>
                                                                            )}
                                                                        </button>
                                                                    </td>
                                                                )
                                                            })
                                                        )}
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}
                        </section>
                    )}

                    {/* TAB 2: REGISTROS */}
                    {activeTab === 'logs' && (
                        <section className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs print:rounded-none print:border-stone-400">
                            {filteredRows.length === 0 ? (
                                <div className="p-10 text-center text-sm font-bold text-stone-500 dark:text-stone-400">
                                    {t('checklist_reports.empty_logs')}
                                </div>
                            ) : (
                                <>
                                    {/* Mobile Cards */}
                                    <div className="lg:hidden print:hidden divide-y divide-stone-100 dark:divide-stone-800">
                                        {filteredRows.map(r => {
                                            const eff = getEffectiveStatus(r)
                                            return (
                                                <button
                                                    key={r.id}
                                                    type="button"
                                                    onClick={() => handleOpenChecklist(r.id)}
                                                    className="w-full text-left p-3.5 hover:bg-stone-50 dark:hover:bg-stone-800/50 space-y-1.5 cursor-pointer"
                                                >
                                                    <div className="flex items-start justify-between gap-2">
                                                        <div className="min-w-0">
                                                            <div className="text-sm font-bold text-[#1C1917] dark:text-stone-100 truncate">
                                                                {typeLabel(r.checklist_type)} · {formatStoreDisplayName(r.store_name)}
                                                            </div>
                                                            <div className="text-xs text-stone-500 dark:text-stone-400 tabular-nums">
                                                                {r.checklist_date} · {r.shift || '—'} · {r.user_name}
                                                            </div>
                                                        </div>
                                                        <span className={`shrink-0 text-sm font-black tabular-nums ${getScoreTextClass(r.score)}`}>
                                                            {r.score !== null ? `${r.score}%` : '—'}
                                                        </span>
                                                    </div>
                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${getStatusBadgeClasses(eff)}`}>
                                                            {statusLabel(eff)}
                                                        </span>
                                                        {r.is_overdue && (
                                                            <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-red-100 text-red-700 border border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800">
                                                                {t('checklist_reports.overdue_badge')}
                                                            </span>
                                                        )}
                                                        {r.duplicate_count && r.duplicate_count > 1 && (
                                                            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                                                {t('checklist_reports.dup_badge').replace('{count}', String(r.duplicate_count))}
                                                            </span>
                                                        )}
                                                        <span className="inline-flex items-center gap-1 text-[10px] text-stone-500 tabular-nums ml-auto">
                                                            <Clock size={10} />
                                                            {formatTempTime12h(r.end_time || r.start_time)}
                                                            {r.duration_min !== null && ` (${r.duration_min} ${t('checklist_reports.min_label')})`}
                                                        </span>
                                                    </div>
                                                </button>
                                            )
                                        })}
                                    </div>

                                    {/* Desktop & Print Table */}
                                    <div className="hidden lg:block print:block overflow-x-auto print:overflow-visible">
                                        <table className="w-full border-collapse text-left">
                                            <thead>
                                                <tr className="bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 text-[10px] font-black uppercase tracking-wider text-stone-600 dark:text-stone-300">
                                                    <th className="px-3 py-2">{t('checklist_reports.col_date')}</th>
                                                    <th className="px-2 py-2">{t('checklist_reports.col_time')}</th>
                                                    <th className="px-2 py-2">{t('checklist_reports.col_duration')}</th>
                                                    <th className="px-2 py-2">{t('checklist_reports.col_store')}</th>
                                                    <th className="px-2 py-2">{t('checklist_reports.col_type')}</th>
                                                    <th className="px-2 py-2 text-center">{t('checklist_reports.col_shift')}</th>
                                                    <th className="px-2 py-2">{t('checklist_reports.col_user')}</th>
                                                    <th className="px-2 py-2 text-center">{t('checklist_reports.col_score')}</th>
                                                    <th className="px-2 py-2">{t('checklist_reports.col_status')}</th>
                                                    <th className="px-2 py-2 text-right print:hidden">{t('checklist_reports.col_actions')}</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-stone-100 dark:divide-stone-800 text-xs">
                                                {filteredRows.map(r => {
                                                    const eff = getEffectiveStatus(r)
                                                    return (
                                                        <tr
                                                            key={r.id}
                                                            onClick={() => handleOpenChecklist(r.id)}
                                                            className="hover:bg-[#FAF8F4] dark:hover:bg-stone-800/40 cursor-pointer transition-colors"
                                                        >
                                                            <td className="px-3 py-2 font-bold tabular-nums whitespace-nowrap text-[#1C1917] dark:text-stone-100">
                                                                {r.checklist_date}
                                                            </td>
                                                            <td className="px-2 py-2 tabular-nums whitespace-nowrap text-stone-600 dark:text-stone-300">
                                                                {formatTempTime12h(r.end_time || r.start_time)}
                                                            </td>
                                                            <td className="px-2 py-2 tabular-nums whitespace-nowrap text-stone-500 dark:text-stone-400">
                                                                {r.duration_min !== null
                                                                    ? `${r.duration_min} ${t('checklist_reports.min_label')}`
                                                                    : '—'}
                                                            </td>
                                                            <td className="px-2 py-2 font-bold whitespace-nowrap text-[#1C1917] dark:text-stone-100">
                                                                {formatStoreDisplayName(r.store_name)}
                                                            </td>
                                                            <td className="px-2 py-2 whitespace-nowrap text-stone-700 dark:text-stone-200">
                                                                {typeLabel(r.checklist_type)}
                                                                {r.duplicate_count && r.duplicate_count > 1 && (
                                                                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 text-[9px] font-black">
                                                                        {t('checklist_reports.dup_badge').replace('{count}', String(r.duplicate_count))}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            <td className="px-2 py-2 text-center font-bold text-stone-600 dark:text-stone-300">
                                                                {r.shift || '—'}
                                                            </td>
                                                            <td className="px-2 py-2 truncate max-w-[160px] text-stone-700 dark:text-stone-200">
                                                                {r.user_name}
                                                            </td>
                                                            <td className={`px-2 py-2 text-center font-black tabular-nums ${getScoreTextClass(r.score)}`}>
                                                                {r.score !== null ? `${r.score}%` : '—'}
                                                            </td>
                                                            <td className="px-2 py-2 whitespace-nowrap">
                                                                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${getStatusBadgeClasses(eff)}`}>
                                                                    {statusLabel(eff)}
                                                                </span>
                                                                {r.is_overdue && (
                                                                    <span className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-black bg-red-100 text-red-700 border border-red-200 dark:bg-red-950/60 dark:text-red-300">
                                                                        {t('checklist_reports.overdue_badge')}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            <td className="px-2 py-2 text-right print:hidden">
                                                                <button
                                                                    type="button"
                                                                    onClick={e => {
                                                                        e.stopPropagation()
                                                                        handleOpenChecklist(r.id)
                                                                    }}
                                                                    className="px-2.5 py-1 rounded-lg bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-[11px] font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 inline-flex items-center gap-1 cursor-pointer"
                                                                >
                                                                    {modalLoadingId === r.id ? (
                                                                        <Loader2 size={12} className="animate-spin text-[#B91C1C]" />
                                                                    ) : (
                                                                        <Eye size={12} />
                                                                    )}
                                                                    <span>{t('checklist_reports.view_detail')}</span>
                                                                </button>
                                                            </td>
                                                        </tr>
                                                    )
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                </>
                            )}
                        </section>
                    )}

                    {/* TAB 3: HALLAZGOS */}
                    {activeTab === 'findings' && (
                        <section className="space-y-3">
                            {/* Detail eligibility helper */}
                            {!canFetchDetails ? (
                                <div className="print:hidden rounded-2xl border border-[#C98A1A]/40 bg-[#FAF8F4] dark:bg-stone-900 px-4 py-3 text-xs font-bold text-[#1C1917] dark:text-stone-200 flex items-start gap-2">
                                    <AlertTriangle size={16} className="text-[#C98A1A] shrink-0 mt-0.5" />
                                    <span>
                                        {storeId === 'all' && sortedAllowedStores.length > 1
                                            ? t('checklist_reports.findings_select_store_hint')
                                            : t('checklist_reports.findings_max_7_days_hint')}
                                    </span>
                                </div>
                            ) : !report.meta.hasDetails ? (
                                <div className="print:hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 px-4 py-3 flex items-center justify-between gap-3">
                                    <span className="text-xs font-bold text-stone-600 dark:text-stone-300">
                                        {t('checklist_reports.findings_packet_title')}
                                    </span>
                                    <button
                                        type="button"
                                        disabled={loadingDetails}
                                        onClick={() => fetchReport(true)}
                                        className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                    >
                                        {loadingDetails ? (
                                            <Loader2 size={14} className="animate-spin" />
                                        ) : (
                                            <FileSpreadsheet size={14} />
                                        )}
                                        <span>{t('checklist_reports.findings_load_btn')}</span>
                                    </button>
                                </div>
                            ) : null}

                            {/* Parsed item-level findings (when includeDetails=1) */}
                            {loadingDetails ? (
                                <div className="py-10">
                                    <SurpriseLoader size="sm" message={t('checklist_reports.loading')} />
                                </div>
                            ) : report.meta.hasDetails ? (
                                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs print:rounded-none print:border-stone-400">
                                    <div className="px-4 py-2.5 bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between">
                                        <h2 className="text-xs font-black uppercase tracking-wider text-[#1C1917] dark:text-stone-100">
                                            {t('checklist_reports.findings_packet_title')}
                                        </h2>
                                        <span className="px-2 py-0.5 rounded-full bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300 border border-red-200 dark:border-red-800 text-[10px] font-black tabular-nums">
                                            {t('checklist_reports.findings_count_badge').replace(
                                                '{count}',
                                                String(report.findings?.length || 0)
                                            )}
                                        </span>
                                    </div>

                                    {!report.findings || report.findings.length === 0 ? (
                                        <div className="p-10 text-center space-y-2">
                                            <CheckCircle2 size={28} className="mx-auto text-emerald-500" />
                                            <p className="text-sm font-bold text-stone-600 dark:text-stone-300">
                                                {t('checklist_reports.empty_findings')}
                                            </p>
                                        </div>
                                    ) : (
                                        <div className="divide-y divide-stone-100 dark:divide-stone-800">
                                            {report.findings.map((f, idx) => (
                                                <button
                                                    key={`${f.checklistId}-${idx}`}
                                                    type="button"
                                                    onClick={() => handleOpenChecklist(f.checklistId)}
                                                    className="w-full text-left px-4 py-3 hover:bg-[#FAF8F4] dark:hover:bg-stone-800/40 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 cursor-pointer"
                                                >
                                                    <div className="min-w-0 space-y-0.5">
                                                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold text-stone-500 dark:text-stone-400">
                                                            <span className="tabular-nums">{f.checklistDate}</span>
                                                            <span>·</span>
                                                            <span>{f.shift || '—'}</span>
                                                            <span>·</span>
                                                            <span className="text-[#B91C1C] dark:text-red-400">
                                                                {typeLabel(f.checklistType)}
                                                            </span>
                                                            <span>·</span>
                                                            <span>{f.userName}</span>
                                                        </div>
                                                        <div className="text-xs sm:text-sm font-bold text-[#1C1917] dark:text-stone-100">
                                                            {f.sectionTitle ? `${f.sectionTitle}: ` : ''}
                                                            {f.itemLabel}
                                                        </div>
                                                        {f.note && (
                                                            <div className="text-xs text-stone-600 dark:text-stone-300 bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 rounded-lg px-2 py-1 mt-1 inline-block">
                                                                <strong>{t('checklist_reports.findings_note_label')}:</strong>{' '}
                                                                {f.note}
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div className="shrink-0 flex items-center gap-2">
                                                        <span className={`px-2.5 py-1 rounded-full text-xs font-black tabular-nums border ${
                                                            f.severity === 'high'
                                                                ? 'bg-red-100 text-red-800 border-red-300 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800'
                                                                : 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                                                        }`}>
                                                            {f.valueDisplay}
                                                            {f.threshold ? ` (${f.threshold})` : ''}
                                                        </span>
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            ) : (
                                /* Summary alert/overdue/rejected rows when item details aren't loaded */
                                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs">
                                    {alertSummaryRows.length === 0 ? (
                                        <div className="p-10 text-center space-y-2">
                                            <CheckCircle2 size={28} className="mx-auto text-emerald-500" />
                                            <p className="text-sm font-bold text-stone-600 dark:text-stone-300">
                                                {t('checklist_reports.empty_findings')}
                                            </p>
                                        </div>
                                    ) : (
                                        <div className="divide-y divide-stone-100 dark:divide-stone-800">
                                            {alertSummaryRows.map(r => (
                                                <button
                                                    key={r.id}
                                                    type="button"
                                                    onClick={() => handleOpenChecklist(r.id)}
                                                    className="w-full text-left px-4 py-3 hover:bg-[#FAF8F4] dark:hover:bg-stone-800/40 flex items-center justify-between gap-3 cursor-pointer"
                                                >
                                                    <div className="min-w-0">
                                                        <div className="text-xs sm:text-sm font-bold text-[#1C1917] dark:text-stone-100 truncate">
                                                            {formatStoreDisplayName(r.store_name)} · {typeLabel(r.checklist_type)}
                                                        </div>
                                                        <div className="text-xs text-stone-500 dark:text-stone-400 tabular-nums">
                                                            {r.checklist_date} · {r.shift || '—'} · {r.user_name}
                                                        </div>
                                                    </div>
                                                    <div className="shrink-0 flex items-center gap-2">
                                                        {r.is_overdue && (
                                                            <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px] font-black border border-red-200 dark:bg-red-950/60 dark:text-red-300">
                                                                {t('checklist_reports.overdue_badge')}
                                                            </span>
                                                        )}
                                                        <span className={`text-sm font-black tabular-nums ${getScoreTextClass(r.score)}`}>
                                                            {r.score !== null ? `${r.score}%` : '—'}
                                                        </span>
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </section>
                    )}

                    {/* PRINT-ONLY SIGNATURE FOOTER */}
                    <div className="hidden print:grid grid-cols-2 gap-12 pt-8 mt-4 text-[10px] text-stone-700">
                        <div className="border-t border-stone-500 pt-1 text-center font-bold">
                            {t('checklist_reports.sig_manager')}
                        </div>
                        <div className="border-t border-stone-500 pt-1 text-center font-bold">
                            {t('checklist_reports.sig_supervisor')}
                        </div>
                    </div>
                </div>
            ) : null}

            {/* REVIEW MODAL (on-demand full detail) */}
            {modalOpen && user && modalRecord && (
                <ChecklistReviewModal
                    isOpen={modalOpen}
                    onClose={() => {
                        setModalOpen(false)
                        setModalRecord(null)
                    }}
                    checklist={modalRecord}
                    currentUser={{
                        id: user.id,
                        name: user.name || user.email,
                        email: user.email,
                        role: user.role,
                        store_id: user.store_id,
                        store_scope: user.store_scope,
                    }}
                    onUpdate={() => fetchReport(Boolean(report?.meta?.hasDetails))}
                    onStatusUpdate={() => fetchReport(Boolean(report?.meta?.hasDetails))}
                    type={modalRecord.checklist_type}
                />
            )}
        </div>
    )
}
