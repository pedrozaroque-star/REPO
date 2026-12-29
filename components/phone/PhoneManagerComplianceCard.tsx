/**
 * @module components/phone/PhoneManagerComplianceCard
 * @description Tabla semáforo ejecutiva de cumplimiento de recados telefónicos por Manager/Empleado y sucursal
 *              (`GET /api/phone/dashboard?entity=compliance`). Muestra mediana de respuesta, `% Llamé y resolví`,
 *              `% Duplicado / No aplica`, `% Nota vacía/floja`, cierres en ráfaga `< 60 s` y clientes que
 *              volvieron a llamar en `< 24 h`, con diseño nativo SM TEG y soporte completo bilingüe.
 *
 * @businessRules
 * - Semáforo `red` (Alerta): `burst60s >= 3`, `dupPct >= 25`, `lazyOrEmptyPct >= 40`, o `medMinutes >= 240` (`closed >= 3`).
 * - Semáforo `amber` (Revisar): `burst60s >= 1`, `dupPct >= 15`, `lazyOrEmptyPct >= 20`, `medMinutes >= 120`, o `repeat24hPct >= 20`.
 * - Semáforo `green` (Bien): el resto de empleados con cierres registrados.
 * - Solo consulta recados reales (`source != 'simulator'`). Respeta RBAC por sucursal desde el backend.
 *
 * @dataFlow
 * - `app/admin/llamadas/page.tsx` -> `<PhoneManagerComplianceCard />`
 *   -> `GET /api/phone/dashboard?entity=compliance&days=<7|14|30>&storeId=<id|all>`
 *   -> Renderizado de tabla responsiva con `<SurpriseLoader size="sm" />`.
 *
 * @notes
 * - Creado en v46 (2026-12-29, Opción A) para dar visibilidad ejecutiva real sobre cierres masivos vs atención efectiva.
 */

'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { BarChart3, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName } from '@/lib/store-display'

export interface ComplianceScoreRow {
  storeId: number
  storeName: string
  resolver: string
  closed: number
  pendingNowStore: number
  calledResolvedPct: number
  duplicatePct: number
  lazyOrEmptyPct: number
  burst60s: number
  repeat24h: number
  repeat24hPct: number
  medMinutes: number | null
  avgHandleSeconds: number | null
  level: 'green' | 'amber' | 'red'
}

interface PhoneManagerComplianceCardProps {
  storeFilter: string
  getAuthHeaders: () => Record<string, string>
  refreshSignal?: number
}

export default function PhoneManagerComplianceCard({
  storeFilter,
  getAuthHeaders,
  refreshSignal = 0
}: PhoneManagerComplianceCardProps) {
  const { t } = useLanguage()
  const [expanded, setExpanded] = useState(true)
  const [days, setDays] = useState<7 | 14 | 30>(14)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rows, setRows] = useState<ComplianceScoreRow[]>([])

  const fetchCompliance = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const qs = new URLSearchParams({
        entity: 'compliance',
        days: String(days)
      })
      if (storeFilter && storeFilter !== 'all') {
        qs.set('storeId', storeFilter)
      }
      const res = await fetch(`/api/phone/dashboard?${qs.toString()}`, {
        headers: getAuthHeaders(),
        cache: 'no-store'
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || t('phone_agent.compliance_load_err'))
      }
      setRows(Array.isArray(data?.rows) ? data.rows : [])
    } catch (err: any) {
      setError(err?.message || t('phone_agent.compliance_load_err'))
    } finally {
      setLoading(false)
    }
  }, [days, storeFilter, getAuthHeaders, t])

  useEffect(() => {
    if (!expanded) return
    void fetchCompliance()
  }, [expanded, fetchCompliance, refreshSignal])

  const redCount = rows.filter((r) => r.level === 'red').length
  const amberCount = rows.filter((r) => r.level === 'amber').length

  const levelBadge = (level: 'green' | 'amber' | 'red') => {
    if (level === 'red') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-200 border border-red-200 dark:border-red-800 whitespace-nowrap">
          ● {t('phone_agent.compliance_level_red')}
        </span>
      )
    }
    if (level === 'amber') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200 border border-amber-200 dark:border-amber-800 whitespace-nowrap">
          ● {t('phone_agent.compliance_level_amber')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800 whitespace-nowrap">
        ● {t('phone_agent.compliance_level_green')}
      </span>
    )
  }

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2.5 text-left cursor-pointer min-w-0"
        >
          <span className="p-2 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900 shrink-0">
            <BarChart3 size={16} />
          </span>
          <div className="min-w-0">
            <div className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
              <span>{t('phone_agent.compliance_title')}</span>
              {redCount > 0 && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-red-600 text-white">
                  {redCount} {t('phone_agent.compliance_level_red')}
                </span>
              )}
              {amberCount > 0 && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-500 text-white">
                  {amberCount} {t('phone_agent.compliance_level_amber')}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('phone_agent.compliance_subtitle')}
            </p>
          </div>
          {expanded ? (
            <ChevronUp size={16} className="text-slate-400 shrink-0" />
          ) : (
            <ChevronDown size={16} className="text-slate-400 shrink-0" />
          )}
        </button>

        {expanded && (
          <div className="flex items-center gap-2">
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value) as 7 | 14 | 30)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs font-bold px-2.5 py-1.5"
            >
              <option value={7}>{t('phone_agent.compliance_days_7')}</option>
              <option value={14}>{t('phone_agent.compliance_days_14')}</option>
              <option value={30}>{t('phone_agent.compliance_days_30')}</option>
            </select>
            <button
              type="button"
              onClick={() => void fetchCompliance()}
              disabled={loading}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
              <span>{t('phone_agent.compliance_refresh')}</span>
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="p-4">
          {loading ? (
            <SurpriseLoader size="sm" message={t('phone_agent.compliance_loading')} />
          ) : error ? (
            <div className="rounded-xl border border-red-200 bg-red-50 dark:bg-red-950/40 dark:border-red-900 px-3 py-2 text-xs font-bold text-red-700 dark:text-red-200">
              {error}
            </div>
          ) : rows.length === 0 ? (
            <p className="text-xs text-slate-500">{t('phone_agent.compliance_empty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] font-black uppercase text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-3">{t('phone_agent.compliance_col_status')}</th>
                    <th className="py-2 pr-3">{t('phone_agent.compliance_col_store')}</th>
                    <th className="py-2 pr-3">{t('phone_agent.compliance_col_manager')}</th>
                    <th className="py-2 px-2 text-right">{t('phone_agent.compliance_col_closed')}</th>
                    <th className="py-2 px-2 text-right">{t('phone_agent.compliance_col_median')}</th>
                    <th className="py-2 px-2 text-right">{t('phone_agent.compliance_col_called')}</th>
                    <th className="py-2 px-2 text-right">{t('phone_agent.compliance_col_dup')}</th>
                    <th className="py-2 px-2 text-right">{t('phone_agent.compliance_col_lazy')}</th>
                    <th className="py-2 px-2 text-right">{t('phone_agent.compliance_col_burst')}</th>
                    <th className="py-2 pl-2 text-right">{t('phone_agent.compliance_col_repeat')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {rows.map((r) => (
                    <tr
                      key={`${r.storeId}-${r.resolver}`}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40"
                    >
                      <td className="py-2 pr-3">{levelBadge(r.level)}</td>
                      <td className="py-2 pr-3 font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatStoreDisplayName(r.storeName || r.storeId)}
                      </td>
                      <td className="py-2 pr-3 font-black text-slate-900 dark:text-white whitespace-nowrap">
                        {r.resolver}
                      </td>
                      <td className="py-2 px-2 text-right font-bold tabular-nums">{r.closed}</td>
                      <td className={`py-2 px-2 text-right font-bold tabular-nums ${
                        (r.medMinutes ?? 0) >= 240 ? 'text-red-600' : (r.medMinutes ?? 0) >= 120 ? 'text-amber-600' : 'text-slate-700 dark:text-slate-200'
                      }`}>
                        {r.medMinutes !== null ? `${r.medMinutes}m` : '—'}
                      </td>
                      <td className="py-2 px-2 text-right font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                        {r.calledResolvedPct}%
                      </td>
                      <td className={`py-2 px-2 text-right font-bold tabular-nums ${
                        r.duplicatePct >= 25 ? 'text-red-600' : r.duplicatePct >= 15 ? 'text-amber-600' : 'text-slate-600 dark:text-slate-300'
                      }`}>
                        {r.duplicatePct}%
                      </td>
                      <td className={`py-2 px-2 text-right font-bold tabular-nums ${
                        r.lazyOrEmptyPct >= 40 ? 'text-red-600' : r.lazyOrEmptyPct >= 20 ? 'text-amber-600' : 'text-slate-600 dark:text-slate-300'
                      }`}>
                        {r.lazyOrEmptyPct}%
                      </td>
                      <td className={`py-2 px-2 text-right font-black tabular-nums ${
                        r.burst60s >= 3 ? 'text-red-600' : r.burst60s >= 1 ? 'text-amber-600' : 'text-slate-500'
                      }`}>
                        {r.burst60s}
                      </td>
                      <td className={`py-2 pl-2 text-right font-bold tabular-nums ${
                        r.repeat24hPct >= 20 ? 'text-amber-600' : 'text-slate-600 dark:text-slate-300'
                      }`}>
                        {r.repeat24h} ({r.repeat24hPct}%)
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
