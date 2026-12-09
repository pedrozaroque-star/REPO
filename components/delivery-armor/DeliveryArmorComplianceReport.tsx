/**
 * @module components/delivery-armor/DeliveryArmorComplianceReport
 * @description Panel nativo SM TEG de Reporte de Adopción y Calidad del Flujo de Blindaje Delivery.
 *              Cruza en tiempo real el 100% de las órdenes de plataformas (DoorDash, Uber Eats, Grubhub)
 *              y el corte en vivo de Toast POS de HOY contra las auditorías de empaque y entrega con PIN RONOS.
 *
 * @businessRules
 * - Muestra únicamente sucursales con tableta activa (o la sucursal bloqueada de la sesión para `manager`/`asistente`).
 * - Mide 4 pilares del flujo esperado:
 *   1) Cobertura contra plataformas (`%` blindadas vs omitidas, por tienda, turno AM/PM y plataforma).
 *   2) Flujo Ideal 2 Pasos (empacada `<= 20 min` tras KDS, cerrada como `DELIVERED` y separación `> 15s` entre Paso 1 y Paso 2).
 *   3) Detección de doble toque inmediato (`<= 15s`), empaque prematuro antes de KDS (`IN_KITCHEN`) y cierre tardío en lote (`> 25m` + `<= 15s`).
 *   4) Trazabilidad de PIN individual RONOS y cumplimiento de alertas telefónicas IA de condimentos.
 * - Soporta exportación CSV (UTF-8 BOM para Excel) e impresión/PDF limpia.
 *
 * @dataFlow
 * - Props (`startDate`, `endDate`, `storeId`, `refreshTick`) -> `GET /api/delivery-armor/compliance`
 *   -> PostgreSQL RPC `get_delivery_armor_compliance_report` + Toast POS en vivo (hoy) -> Tablas y KPIs.
 *
 * @notes
 * - Respeta estrictamente el diseño claro nativo SM TEG (`.agents/rules/ui-design-native-teg.md`),
 *   el cargador oficial `<SurpriseLoader />` y el protocolo bilingüe `useLanguage()`.
 */

'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName } from '@/lib/store-display'
import { getEffectiveTabletStaffToken } from '@/lib/tablet-cache-cleaner'
import SurpriseLoader from '@/components/SurpriseLoader'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Download,
  PhoneCall,
  Printer,
  Radio,
  ShieldCheck,
  Users,
  Zap
} from 'lucide-react'

export interface StoreComplianceRow {
  store_id: number
  store_name: string
  has_tablet: boolean
  first_audit_la: string | null
  last_audit_la: string | null
  platform_orders: number
  audited_orders: number
  skipped_orders: number
  adoption_pct: number | null
  am_orders: number
  am_audited: number
  pm_orders: number
  pm_audited: number
  total_range_audits: number
  total_packed: number
  delivered: number
  unclaimed_2h: number
  packed_open: number
  double_tap_15s: number
  double_tap_pct: number
  fast_16_60s: number
  proper_gt_60s: number
  packed_in_kitchen: number
  packed_in_kitchen_pct: number
  packed_prompt_15m: number
  late_batch_cleared: number
  ideal_2step_flow: number
  ideal_2step_pct: number
  median_kds_to_pack_min: number | null
  median_pack_to_handoff_sec: number | null
  distinct_packers: number
  cross_cashier_handoffs: number
  with_catering_boxes: number
  phone_notes_total: number
  phone_notes_applied: number
  phone_notes_pending: number
  phone_notes_avg_min: number | null
}

export interface PlatformComplianceRow {
  store_id: number
  store_name: string
  platform: string
  fulfillment_type: string
  total_orders: number
  audited: number
  skipped: number
  adoption_pct: number
}

export interface DailyComplianceRow {
  store_id: number
  store_name: string
  business_date: string
  platform_orders: number
  audited: number
  skipped: number
  adoption_pct: number
  delivered: number
  unclaimed_2h: number
  double_tap_15s: number
}

export interface CashierComplianceRow {
  store_id: number
  store_name: string
  cashier_name: string
  total_packed: number
  delivered: number
  unclaimed_2h: number
  double_tap_15s: number
  double_tap_pct: number
  packed_in_kitchen: number
  late_batch_cleared: number
  median_pack_to_handoff_sec: number | null
  am_cnt: number
  pm_cnt: number
}

export interface LiveTodayRow {
  store_id: number
  store_name: string
  business_date: string
  total_toast_orders: number
  doordash_total: number
  ubereats_total: number
  grubhub_total: number
  toast_online_total: number
  audited_orders: number
  delivered_orders: number
  packed_ready_orders: number
  unclaimed_2h_orders: number
  unpacked_active_orders: number
  double_tap_15s: number
  packed_in_kitchen: number
  coverage_pct: number | null
  fetched_at: string
  error?: string
}

interface CompliancePayload {
  ok: boolean
  todayBusinessDate: string
  meta: {
    start_date: string
    end_date: string
    max_platform_date: string | null
    active_store_ids: number[]
  }
  stores: StoreComplianceRow[]
  platforms: PlatformComplianceRow[]
  daily: DailyComplianceRow[]
  cashiers: CashierComplianceRow[]
  liveToday: LiveTodayRow[]
  liveTodayPartial?: boolean
}

interface Props {
  startDate: string
  endDate: string
  selectedStoreId: number
  storePolicyReady: boolean
  missingStoreAssignment: boolean
  refreshTick: number
  onLoadingChange?: (loading: boolean) => void
}

function formatSecHuman(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '—'
  const rounded = Math.max(0, Math.round(Number(sec)))
  if (rounded < 60) return `${rounded}s`
  const mins = Math.floor(rounded / 60)
  const rem = rounded % 60
  return rem === 0 ? `${mins}m` : `${mins}m ${String(rem).padStart(2, '0')}s`
}

function formatPlatformLabel(platform: string): string {
  switch (platform) {
    case 'DOORDASH':
      return 'DoorDash'
    case 'UBER_EATS':
      return 'Uber Eats'
    case 'GRUBHUB':
      return 'Grubhub'
    case 'TOAST_ONLINE':
      return 'Toast Online'
    default:
      return platform
  }
}

function escapeCsvCell(val: unknown): string {
  const s = String(val ?? '')
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

export default function DeliveryArmorComplianceReport({
  startDate,
  endDate,
  selectedStoreId,
  storePolicyReady,
  missingStoreAssignment,
  refreshTick,
  onLoadingChange
}: Props) {
  const { t } = useLanguage()
  const [data, setData] = useState<CompliancePayload | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [cashierFilter, setCashierFilter] = useState<'FLAGGED' | 'ALL'>('FLAGGED')

  const fetchReport = useCallback(async () => {
    if (!storePolicyReady || missingStoreAssignment || !startDate || !endDate) return
    setLoading(true)
    onLoadingChange?.(true)
    setError(null)
    try {
      const url = new URL('/api/delivery-armor/compliance', window.location.origin)
      url.searchParams.set('startDate', startDate)
      url.searchParams.set('endDate', endDate)
      if (selectedStoreId > 0) {
        url.searchParams.set('storeId', String(selectedStoreId))
      }
      url.searchParams.set('includeLiveToday', '1')

      const staffToken = getEffectiveTabletStaffToken()
      const res = await fetch(url.toString(), {
        cache: 'no-store',
        headers: staffToken ? { Authorization: `Bearer ${staffToken}` } : undefined
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || t('blindaje_delivery.report_error'))
      }
      setData(json as CompliancePayload)
    } catch (err: any) {
      setError(err?.message || t('blindaje_delivery.report_error'))
    } finally {
      setLoading(false)
      onLoadingChange?.(false)
    }
  }, [storePolicyReady, missingStoreAssignment, startDate, endDate, selectedStoreId, onLoadingChange, t])

  useEffect(() => {
    void fetchReport()
  }, [fetchReport, refreshTick])

  const totals = useMemo(() => {
    const stores = data?.stores || []
    let platformOrders = 0
    let auditedOrders = 0
    let skippedOrders = 0
    let totalPacked = 0
    let delivered = 0
    let unclaimed2h = 0
    let doubleTap15s = 0
    let packedInKitchen = 0
    let idealFlow = 0
    let notesTotal = 0
    let notesApplied = 0

    for (const s of stores) {
      platformOrders += Number(s.platform_orders || 0)
      auditedOrders += Number(s.audited_orders || 0)
      skippedOrders += Number(s.skipped_orders || 0)
      totalPacked += Number(s.total_packed || 0)
      delivered += Number(s.delivered || 0)
      unclaimed2h += Number(s.unclaimed_2h || 0)
      doubleTap15s += Number(s.double_tap_15s || 0)
      packedInKitchen += Number(s.packed_in_kitchen || 0)
      idealFlow += Number(s.ideal_2step_flow || 0)
      notesTotal += Number(s.phone_notes_total || 0)
      notesApplied += Number(s.phone_notes_applied || 0)
    }

    const coveragePct = platformOrders > 0 ? Number(((auditedOrders / platformOrders) * 100).toFixed(1)) : null
    const idealFlowPct = totalPacked > 0 ? Number(((idealFlow / totalPacked) * 100).toFixed(1)) : 0
    const doubleTapPct = delivered > 0 ? Number(((doubleTap15s / delivered) * 100).toFixed(1)) : 0
    const handoffPct = totalPacked > 0 ? Number(((delivered / totalPacked) * 100).toFixed(1)) : 0

    return {
      platformOrders,
      auditedOrders,
      skippedOrders,
      totalPacked,
      delivered,
      unclaimed2h,
      doubleTap15s,
      packedInKitchen,
      idealFlow,
      notesTotal,
      notesApplied,
      coveragePct,
      idealFlowPct,
      doubleTapPct,
      handoffPct
    }
  }, [data])

  const isCashierFlagged = useCallback((c: CashierComplianceRow) => {
    return (
      (c.total_packed >= 8 && c.double_tap_pct >= 25) ||
      c.packed_in_kitchen >= 4 ||
      c.unclaimed_2h >= 2 ||
      c.late_batch_cleared >= 3
    )
  }, [])

  const getCashierCoaching = useCallback(
    (c: CashierComplianceRow): { label: string; severity: 'ok' | 'warn' | 'danger' } => {
      if (c.unclaimed_2h >= 2) {
        return { label: t('blindaje_delivery.report_action_unclaimed'), severity: 'danger' }
      }
      if (c.late_batch_cleared >= 3) {
        return { label: t('blindaje_delivery.report_action_late_batch'), severity: 'danger' }
      }
      if (c.total_packed >= 8 && c.double_tap_pct >= 35) {
        return { label: t('blindaje_delivery.report_action_double_tap'), severity: 'danger' }
      }
      if (c.packed_in_kitchen >= 4) {
        return { label: t('blindaje_delivery.report_action_pre_kds'), severity: 'warn' }
      }
      if (c.total_packed >= 8 && c.double_tap_pct >= 25) {
        return { label: t('blindaje_delivery.report_action_double_tap'), severity: 'warn' }
      }
      return { label: t('blindaje_delivery.report_action_ok'), severity: 'ok' }
    },
    [t]
  )

  const { flaggedCashiers, visibleCashiers } = useMemo(() => {
    const all = data?.cashiers || []
    const flagged = all.filter(isCashierFlagged)
    return {
      flaggedCashiers: flagged,
      visibleCashiers: cashierFilter === 'FLAGGED' && flagged.length > 0 ? flagged : all
    }
  }, [data, cashierFilter, isCashierFlagged])

  const handleExportCsv = () => {
    if (!data) return
    const lines: string[] = []
    lines.push('=== RESUMEN POR SUCURSAL ===')
    lines.push(
      [
        'Sucursal',
        'Ordenes App',
        'Blindadas',
        'Omitidas',
        '% Cobertura',
        'Entregadas',
        'Sin Cerrar (+2H)',
        'Mediana KDS->Empaque (min)',
        'Mediana Empaque->Chofer (seg)',
        'Doble Toque <=15s',
        '% Doble Toque',
        'Antes KDS (IN_KITCHEN)',
        '% Flujo Ideal 2 Pasos',
        'PINs Distintos',
        'Notas IA Aplicadas'
      ]
        .map(escapeCsvCell)
        .join(',')
    )
    for (const s of data.stores) {
      lines.push(
        [
          formatStoreDisplayName({ id: s.store_id, name: s.store_name }),
          s.platform_orders,
          s.audited_orders,
          s.skipped_orders,
          s.adoption_pct ?? '',
          s.delivered,
          s.unclaimed_2h,
          s.median_kds_to_pack_min ?? '',
          s.median_pack_to_handoff_sec ?? '',
          s.double_tap_15s,
          s.double_tap_pct,
          s.packed_in_kitchen,
          s.ideal_2step_pct,
          s.distinct_packers,
          `${s.phone_notes_applied}/${s.phone_notes_total}`
        ]
          .map(escapeCsvCell)
          .join(',')
      )
    }

    lines.push('')
    lines.push('=== COLABORADORES (CALIDAD DEL FLUJO) ===')
    lines.push(
      [
        'Sucursal',
        'Colaborador',
        'Empacadas',
        'Entregadas',
        '+2H',
        'Doble Toque <=15s',
        '% Doble Toque',
        'Antes KDS',
        'Lote Tardio',
        'Mediana 1->2 (seg)',
        'AM',
        'PM'
      ]
        .map(escapeCsvCell)
        .join(',')
    )
    for (const c of data.cashiers) {
      lines.push(
        [
          formatStoreDisplayName({ id: c.store_id, name: c.store_name }),
          c.cashier_name,
          c.total_packed,
          c.delivered,
          c.unclaimed_2h,
          c.double_tap_15s,
          c.double_tap_pct,
          c.packed_in_kitchen,
          c.late_batch_cleared,
          c.median_pack_to_handoff_sec ?? '',
          c.am_cnt,
          c.pm_cnt
        ]
          .map(escapeCsvCell)
          .join(',')
      )
    }

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `Blindaje_Delivery_Adopcion_${startDate}_a_${endDate}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  if (loading && !data) {
    return (
      <div className="py-12">
        <SurpriseLoader message={t('blindaje_delivery.report_loading')} />
      </div>
    )
  }

  return (
    <div className="relative space-y-6">
      {loading && data && <SurpriseLoader overlay message={t('blindaje_delivery.report_loading')} />}

      {error && (
        <div className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-300 text-xs font-bold">
          {error}
        </div>
      )}

      {/* Acciones de exportación */}
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {t('blindaje_delivery.report_legend_ideal')}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={!data}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-slate-500" />
            <span>{t('blindaje_delivery.report_export_csv')}</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            disabled={!data}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5 text-slate-500" />
            <span>{t('blindaje_delivery.report_print_pdf')}</span>
          </button>
        </div>
      </div>

      {/* 1. TARJETAS KPI DEL REPORTE */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-4 border-l-4 border-l-emerald-600">
          <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 flex items-center justify-center text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/40 shrink-0">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 block">
              {t('blindaje_delivery.report_kpi_coverage')}
            </span>
            <span className="text-2xl font-black text-emerald-600 dark:text-emerald-400">
              {totals.coveragePct !== null ? `${totals.coveragePct}%` : '—'}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
              {t('blindaje_delivery.report_kpi_coverage_sub', {
                audited: totals.auditedOrders.toLocaleString(),
                total: totals.platformOrders.toLocaleString(),
                skipped: totals.skippedOrders.toLocaleString()
              })}
            </span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-4 border-l-4 border-l-blue-600">
          <div className="w-12 h-12 rounded-xl bg-blue-50 dark:bg-blue-950/40 flex items-center justify-center text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800/40 shrink-0">
            <Activity className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 block">
              {t('blindaje_delivery.report_kpi_ideal_flow')}
            </span>
            <span className="text-2xl font-black text-blue-600 dark:text-blue-400">
              {totals.idealFlowPct}%
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
              {t('blindaje_delivery.report_kpi_ideal_flow_sub')}
            </span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-4 border-l-4 border-l-amber-500">
          <div className="w-12 h-12 rounded-xl bg-amber-50 dark:bg-amber-950/40 flex items-center justify-center text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800/40 shrink-0">
            <Zap className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 block">
              {t('blindaje_delivery.report_kpi_double_tap')}
            </span>
            <span className="text-2xl font-black text-amber-600 dark:text-amber-400">
              {totals.doubleTapPct}%{' '}
              <span className="text-sm font-bold text-slate-400">({totals.doubleTap15s})</span>
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
              {t('blindaje_delivery.report_kpi_double_tap_sub', {
                preKds: totals.packedInKitchen.toLocaleString()
              })}
            </span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-4 border-l-4 border-l-red-600">
          <div className="w-12 h-12 rounded-xl bg-red-50 dark:bg-red-950/40 flex items-center justify-center text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800/40 shrink-0">
            <PhoneCall className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 block">
              {t('blindaje_delivery.report_kpi_handoff_notes')}
            </span>
            <span className="text-2xl font-black text-slate-900 dark:text-white">
              {totals.handoffPct}%
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
              {t('blindaje_delivery.report_kpi_handoff_notes_sub', {
                unclaimed: totals.unclaimed2h,
                notesApplied: totals.notesApplied,
                notesTotal: totals.notesTotal
              })}
            </span>
          </div>
        </div>
      </div>

      {/* 2. CORTE EN VIVO DE HOY VS. TOAST POS */}
      {data && data.liveToday && data.liveToday.length > 0 && (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-800/40">
            <div className="flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/40 flex items-center justify-center text-red-600">
                <Radio className="w-4 h-4" />
              </span>
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  {t('blindaje_delivery.report_live_today_title')}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {t('blindaje_delivery.report_live_today_subtitle', { date: data.todayBusinessDate })}
                </p>
              </div>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider text-[11px]">
                  <th className="py-3 px-4">{t('blindaje_delivery.col_store')}</th>
                  <th className="py-3 px-4 text-right">{t('blindaje_delivery.report_live_col_toast')}</th>
                  <th className="py-3 px-4 text-right">{t('blindaje_delivery.report_live_col_channels')}</th>
                  <th className="py-3 px-4 text-right">{t('blindaje_delivery.report_live_col_audited')}</th>
                  <th className="py-3 px-4 text-right">{t('blindaje_delivery.report_live_col_active')}</th>
                  <th className="py-3 px-4 text-right">{t('blindaje_delivery.report_live_col_unclaimed')}</th>
                  <th className="py-3 px-4 text-right">{t('blindaje_delivery.report_live_col_dt')}</th>
                  <th className="py-3 px-4">{t('blindaje_delivery.report_live_col_status')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {data.liveToday.map(row => {
                  const dtPct =
                    row.delivered_orders > 0
                      ? Math.round((row.double_tap_15s / row.delivered_orders) * 100)
                      : 0
                  const hasUnclaimed = row.unclaimed_2h_orders > 0
                  const highDt = row.delivered_orders >= 5 && dtPct >= 30
                  return (
                    <tr key={row.store_id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-4 font-bold text-slate-900 dark:text-white">
                        {formatStoreDisplayName({ id: row.store_id, name: row.store_name })}
                      </td>
                      <td className="py-3 px-4 text-right font-bold text-slate-800 dark:text-slate-200">
                        {row.error ? '—' : row.total_toast_orders}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {row.error
                          ? '—'
                          : `${row.doordash_total} / ${row.ubereats_total} / ${row.grubhub_total} / ${row.toast_online_total}`}
                      </td>
                      <td className="py-3 px-4 text-right font-bold text-emerald-700 dark:text-emerald-400">
                        {row.error
                          ? '—'
                          : `${row.audited_orders} (${row.coverage_pct !== null ? `${row.coverage_pct}%` : '—'})`}
                      </td>
                      <td className="py-3 px-4 text-right text-slate-600 dark:text-slate-300">
                        {row.error ? '—' : row.packed_ready_orders + row.unpacked_active_orders}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <span
                          className={`font-bold ${
                            hasUnclaimed ? 'text-red-600 dark:text-red-400' : 'text-slate-500'
                          }`}
                        >
                          {row.error ? '—' : row.unclaimed_2h_orders}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        <span
                          className={`font-bold ${
                            highDt ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-slate-300'
                          }`}
                        >
                          {row.error ? '—' : `${row.double_tap_15s} (${dtPct}%)`}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        {row.error ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-semibold">
                            {row.error}
                          </span>
                        ) : hasUnclaimed ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/40 text-red-700 dark:text-red-300 text-[11px] font-bold">
                            <AlertTriangle className="w-3 h-3" />
                            {t('blindaje_delivery.report_live_status_unclaimed_warn')}
                          </span>
                        ) : highDt ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/40 text-amber-700 dark:text-amber-300 text-[11px] font-bold">
                            <Zap className="w-3 h-3" />
                            {t('blindaje_delivery.report_live_status_dt_warn')}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/40 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">
                            <CheckCircle2 className="w-3 h-3" />
                            {t('blindaje_delivery.report_live_status_ok')}
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3. RESUMEN COMPARATIVO POR SUCURSAL */}
      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
          <h2 className="text-sm font-bold text-slate-900 dark:text-white">
            {t('blindaje_delivery.report_stores_title')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('blindaje_delivery.report_stores_subtitle', {
              maxDate: data?.meta?.max_platform_date || endDate
            })}
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider text-[11px]">
                <th className="py-3 px-4">{t('blindaje_delivery.col_store')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_platform_orders')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_audited')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_skipped')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_coverage')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_shift_split')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_median_kds_pack')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_median_pack_handoff')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_double_tap')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_pre_kds')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_ideal_flow')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_pins')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_phone_notes')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(!data?.stores || data.stores.length === 0) ? (
                <tr>
                  <td colSpan={13} className="py-10 text-center text-slate-500 dark:text-slate-400">
                    {t('blindaje_delivery.report_empty_stores')}
                  </td>
                </tr>
              ) : (
                data.stores.map(s => {
                  const cov = s.adoption_pct
                  const covClass =
                    cov === null
                      ? 'text-slate-400'
                      : cov >= 98
                      ? 'text-emerald-700 dark:text-emerald-400 font-black'
                      : cov >= 90
                      ? 'text-amber-700 dark:text-amber-400 font-black'
                      : 'text-red-600 dark:text-red-400 font-black'
                  const dtHigh = s.double_tap_pct >= 24
                  const preKdsHigh = s.packed_in_kitchen_pct >= 3
                  return (
                    <tr key={s.store_id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-4 font-bold text-slate-900 dark:text-white whitespace-nowrap">
                        {formatStoreDisplayName({ id: s.store_id, name: s.store_name })}
                        {!s.has_tablet && (
                          <span className="block text-[10px] font-normal text-amber-600">
                            {t('blindaje_delivery.report_no_tablet_notice')}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right font-semibold text-slate-700 dark:text-slate-200">
                        {s.platform_orders.toLocaleString()}
                      </td>
                      <td className="py-3 px-3 text-right font-semibold text-slate-900 dark:text-white">
                        {s.audited_orders.toLocaleString()}
                      </td>
                      <td className="py-3 px-3 text-right">
                        <span
                          className={
                            s.skipped_orders > 0
                              ? 'font-bold text-red-600 dark:text-red-400'
                              : 'text-slate-400'
                          }
                        >
                          {s.skipped_orders}
                        </span>
                      </td>
                      <td className={`py-3 px-3 text-right ${covClass}`}>
                        {cov !== null ? `${cov}%` : '—'}
                      </td>
                      <td className="py-3 px-3 text-right font-mono text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {s.am_audited}/{s.am_orders} · {s.pm_audited}/{s.pm_orders}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {s.median_kds_to_pack_min !== null ? `${s.median_kds_to_pack_min}m` : '—'}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatSecHuman(s.median_pack_to_handoff_sec)}
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <span
                          className={
                            dtHigh
                              ? 'font-bold text-amber-700 dark:text-amber-400'
                              : 'text-slate-700 dark:text-slate-300'
                          }
                        >
                          {s.double_tap_pct}% ({s.double_tap_15s})
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <span
                          className={
                            preKdsHigh
                              ? 'font-bold text-amber-700 dark:text-amber-400'
                              : 'text-slate-600 dark:text-slate-400'
                          }
                        >
                          {s.packed_in_kitchen_pct}% ({s.packed_in_kitchen})
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-bold ${
                            s.ideal_2step_pct >= 80
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/40'
                              : s.ideal_2step_pct >= 70
                              ? 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/40'
                              : 'bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800/40'
                          }`}
                        >
                          {s.ideal_2step_pct}%
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right font-semibold text-slate-700 dark:text-slate-300">
                        {s.distinct_packers}
                      </td>
                      <td className="py-3 px-3 text-right font-mono text-[11px] text-slate-700 dark:text-slate-300">
                        {s.phone_notes_applied}/{s.phone_notes_total}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 4. DESGLOSE POR PLATAFORMA Y EVOLUCIÓN DIARIA (GRID 2 COLUMNAS EN DESKTOP) */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Desglose por Plataforma */}
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              {t('blindaje_delivery.report_platforms_title')}
            </h2>
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800 text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider text-[11px]">
                  <th className="py-2.5 px-4">{t('blindaje_delivery.col_store')}</th>
                  <th className="py-2.5 px-3">{t('blindaje_delivery.channel')}</th>
                  <th className="py-2.5 px-3">{t('blindaje_delivery.report_platforms_col_fulfillment')}</th>
                  <th className="py-2.5 px-3 text-right">{t('blindaje_delivery.report_col_audited')}</th>
                  <th className="py-2.5 px-4 text-right">{t('blindaje_delivery.report_col_coverage')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {(data?.platforms || []).map((p, idx) => (
                  <tr key={`${p.store_id}-${p.platform}-${p.fulfillment_type}-${idx}`}>
                    <td className="py-2.5 px-4 font-semibold text-slate-900 dark:text-white">
                      {formatStoreDisplayName({ id: p.store_id, name: p.store_name })}
                    </td>
                    <td className="py-2.5 px-3 font-semibold text-slate-700 dark:text-slate-200">
                      {formatPlatformLabel(p.platform)}
                    </td>
                    <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400 text-[11px]">
                      {p.fulfillment_type}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-slate-700 dark:text-slate-200">
                      {p.audited}/{p.total_orders}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-bold ${
                        p.adoption_pct >= 98
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : p.adoption_pct >= 90
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {p.adoption_pct}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Evolución Día por Día */}
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              {t('blindaje_delivery.report_daily_title')}
            </h2>
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800 text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider text-[11px]">
                  <th className="py-2.5 px-4">{t('blindaje_delivery.report_daily_col_date')}</th>
                  <th className="py-2.5 px-3">{t('blindaje_delivery.col_store')}</th>
                  <th className="py-2.5 px-3 text-right">{t('blindaje_delivery.report_col_audited')}</th>
                  <th className="py-2.5 px-3 text-right">{t('blindaje_delivery.report_col_coverage')}</th>
                  <th className="py-2.5 px-3 text-right">{t('blindaje_delivery.report_cashiers_col_unclaimed')}</th>
                  <th className="py-2.5 px-4 text-right">{t('blindaje_delivery.report_col_double_tap')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {(data?.daily || []).map(d => {
                  const dtPct = d.delivered > 0 ? Math.round((d.double_tap_15s / d.delivered) * 100) : 0
                  return (
                    <tr key={`${d.business_date}-${d.store_id}`}>
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-700 dark:text-slate-300">
                        {d.business_date}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">
                        {formatStoreDisplayName({ id: d.store_id, name: d.store_name })}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700 dark:text-slate-200">
                        {d.audited}/{d.platform_orders}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-bold ${
                          d.adoption_pct >= 98
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : d.adoption_pct >= 90
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {d.adoption_pct}%
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <span className={d.unclaimed_2h > 0 ? 'font-bold text-red-600' : 'text-slate-400'}>
                          {d.unclaimed_2h}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <span
                          className={
                            dtPct >= 30
                              ? 'font-bold text-amber-700 dark:text-amber-400'
                              : 'text-slate-600 dark:text-slate-300'
                          }
                        >
                          {d.double_tap_15s} ({dtPct}%)
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* 5. CALIDAD DEL FLUJO POR COLABORADOR (CAPACITACIÓN PUNTUAL) */}
      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-300">
              <Users className="w-4 h-4" />
            </span>
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              {t('blindaje_delivery.report_cashiers_title')}
            </h2>
          </div>

          <div className="flex items-center gap-1.5 print:hidden">
            <button
              type="button"
              onClick={() => setCashierFilter('FLAGGED')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                cashierFilter === 'FLAGGED'
                  ? 'bg-red-600 text-white border-red-600'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50'
              }`}
            >
              {t('blindaje_delivery.report_cashiers_filter_flagged', {
                count: flaggedCashiers.length
              })}
            </button>
            <button
              type="button"
              onClick={() => setCashierFilter('ALL')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                cashierFilter === 'ALL'
                  ? 'bg-red-600 text-white border-red-600'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50'
              }`}
            >
              {t('blindaje_delivery.report_cashiers_filter_all', {
                count: (data?.cashiers || []).length
              })}
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider text-[11px]">
                <th className="py-3 px-4">{t('blindaje_delivery.col_store')}</th>
                <th className="py-3 px-3">{t('blindaje_delivery.report_cashiers_col_staff')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_cashiers_col_packed')}</th>
                <th className="py-3 px-3 text-center">{t('blindaje_delivery.report_cashiers_col_shift')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_double_tap')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_median_pack_handoff')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_col_pre_kds')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_cashiers_col_unclaimed')}</th>
                <th className="py-3 px-3 text-right">{t('blindaje_delivery.report_cashiers_col_late_batch')}</th>
                <th className="py-3 px-4">{t('blindaje_delivery.report_cashiers_col_action')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {visibleCashiers.map(c => {
                const coaching = getCashierCoaching(c)
                const shiftLabel =
                  c.am_cnt > 0 && c.pm_cnt > 0
                    ? 'AM / PM'
                    : c.am_cnt >= c.pm_cnt
                    ? 'AM'
                    : 'PM'
                return (
                  <tr
                    key={`${c.store_id}-${c.cashier_name}`}
                    className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                  >
                    <td className="py-3 px-4 font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {formatStoreDisplayName({ id: c.store_id, name: c.store_name })}
                    </td>
                    <td className="py-3 px-3 font-bold text-slate-900 dark:text-white whitespace-nowrap">
                      {c.cashier_name}
                    </td>
                    <td className="py-3 px-3 text-right font-semibold text-slate-700 dark:text-slate-200">
                      {c.total_packed}
                    </td>
                    <td className="py-3 px-3 text-center">
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-bold">
                        {shiftLabel}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      <span
                        className={
                          c.double_tap_pct >= 35
                            ? 'font-black text-red-600 dark:text-red-400'
                            : c.double_tap_pct >= 25
                            ? 'font-bold text-amber-700 dark:text-amber-400'
                            : 'text-slate-700 dark:text-slate-300'
                        }
                      >
                        {c.double_tap_15s} ({c.double_tap_pct}%)
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      {formatSecHuman(c.median_pack_to_handoff_sec)}
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span
                        className={
                          c.packed_in_kitchen >= 4
                            ? 'font-bold text-amber-700 dark:text-amber-400'
                            : 'text-slate-500'
                        }
                      >
                        {c.packed_in_kitchen}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span className={c.unclaimed_2h > 0 ? 'font-bold text-red-600' : 'text-slate-400'}>
                        {c.unclaimed_2h}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span
                        className={
                          c.late_batch_cleared >= 3 ? 'font-bold text-red-600' : 'text-slate-400'
                        }
                      >
                        {c.late_batch_cleared}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                          coaching.severity === 'danger'
                            ? 'bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800/40'
                            : coaching.severity === 'warn'
                            ? 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/40'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/40'
                        }`}
                      >
                        {coaching.label}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
