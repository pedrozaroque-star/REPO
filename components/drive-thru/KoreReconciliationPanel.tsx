/**
 * @module components/drive-thru/KoreReconciliationPanel
 * @description Panel administrativo nativo SM TEG para visualizar la conciliación forense
 *   Kore Drive-Thru ↔ Toast POS, alertas acústicas (`kore_audio_quality_metrics`) y la cola
 *   de candidatos de auto-aprendizaje con compuertas (`kore_learning_candidates`).
 *
 * @businessRules
 * - Diseño claro nativo SM TEG (`.agents/rules/ui-design-native-teg.md`): cero gradientes oscuros
 *   tipo IA, controles `<select>`/`<input type="date">` siempre legibles y soporte `dark:*`.
 * - Indicador oficial obligatorio `<SurpriseLoader />` (`.agents/rules/mandatory-surprise-loader.md`)
 *   en carga inicial y `overlay` en recargas; `Loader2` únicamente dentro de botones de acción.
 * - Bilingüe 100% vía `useLanguage()` (`koreRecon.*` en `lib/i18n.tsx`).
 * - Nombres de cara al cliente para sucursales LA #5/#6/#7 (`formatCustomerStoreName`).
 * - Protección `server-db-protection.md`: todo `fetch()` usa `AbortSignal.timeout` + `AbortController`
 *   al desmontar o cambiar filtros, sin reintentos automáticos en cascada.
 * - `POST run_reconciliation` usa `dryRun: true` por defecto; aprobar/rechazar/revertir candidatos
 *   pide confirmación explícita en el navegador antes de enviar la mutación.
 *
 * @dataFlow
 * - `GET /api/drive-thru/kore/reconciliation?storeId=...&startDate=...&endDate=...&rootCause=...`
 * - `POST /api/drive-thru/kore/reconciliation` (`run_reconciliation` | `review_candidate`)
 *
 * @notes
 * - Si la migración SQL `20261228_kore_toast_contrast_self_learning.sql` aún no se aplica en
 *   Supabase, muestra un aviso informativo limpio sin errores 500 ni pantallas rotas.
 */
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  GitCompare,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Volume2,
  XCircle,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { formatCustomerStoreName } from '@/lib/customer-store-names'

interface ReconRow {
  id: string
  store_id: number
  business_date: string
  kore_session_id: string | null
  lane: number | null
  kore_subtotal_cents: number
  toast_check_number: string | null
  toast_subtotal_cents: number | null
  subtotal_delta_cents: number | null
  match_status: string
  match_confidence: number
  root_cause: string
  root_cause_reason: string | null
  engine_version: string | null
}

interface CandidateRow {
  id: string
  store_id: number | null
  dedupe_key: string
  candidate_type: string
  risk_tier: 'safe_auto_canary' | 'owner_approval' | 'hardware_ops'
  status: 'draft' | 'canary' | 'approved' | 'rejected' | 'rolled_back'
  title_es: string
  title_en: string
  proposed_action_es: string
  proposed_action_en: string
  support_count: number
  audio_confirmed: boolean
  regression_status: string
  baseline_error_rate: number | null
  canary_error_rate: number | null
  rollback_reason: string | null
}

interface SummaryData {
  totalRecords: number
  exactMatches: number
  partialMatches: number
  ambiguousRejected: number
  unmatchedKore: number
  unmatchedToast: number
  exactMatchRatePct: number
  totalAbsDeltaCents: number
  audioFlaggedCount: number
  pendingCandidates: number
}

interface KoreReconciliationPanelProps {
  storeId: number
  isAdmin: boolean
}

const FETCH_TIMEOUT_MS = 20_000

function getPacificTodayYmd(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date())
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const h = Number(map.hour || '0')
  const dt = new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)))
  if (h < 6) dt.setUTCDate(dt.getUTCDate() - 1)
  return dt.toISOString().slice(0, 10)
}

function getAuthHeaders(): Record<string, string> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

function buildSignal(ms: number, ctrl?: AbortController): AbortSignal {
  const tSig = AbortSignal.timeout(ms)
  if (!ctrl) return tSig
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([ctrl.signal, tSig])
  tSig.addEventListener('abort', () => ctrl.abort(tSig.reason), { once: true })
  return ctrl.signal
}

function formatUsd(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—'
  const sign = cents < 0 ? '-' : ''
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`
}

export default function KoreReconciliationPanel({ storeId, isAdmin }: KoreReconciliationPanelProps) {
  const { t, language } = useLanguage()
  const [date, setDate] = useState<string>(() => getPacificTodayYmd())
  const [rootCause, setRootCause] = useState<string>('all')
  const [recons, setRecons] = useState<ReconRow[]>([])
  const [candidates, setCandidates] = useState<CandidateRow[]>([])
  const [summary, setSummary] = useState<SummaryData>({
    totalRecords: 0,
    exactMatches: 0,
    partialMatches: 0,
    ambiguousRejected: 0,
    unmatchedKore: 0,
    unmatchedToast: 0,
    exactMatchRatePct: 0,
    totalAbsDeltaCents: 0,
    audioFlaggedCount: 0,
    pendingCandidates: 0,
  })
  const [migrationRequired, setMigrationRequired] = useState(false)
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [banner, setBanner] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  const loadData = useCallback(async () => {
    if (!Number.isInteger(storeId) || storeId <= 0) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({
        storeId: String(storeId),
        startDate: date,
        endDate: date,
        rootCause,
      })
      const res = await fetch(`/api/drive-thru/kore/reconciliation?${params.toString()}`, {
        headers: getAuthHeaders(),
        signal: buildSignal(FETCH_TIMEOUT_MS, ctrl),
      })
      const data = (await res.json().catch(() => null)) as Record<string, any> | null
      if (!mountedRef.current || ctrl.signal.aborted) return
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      setMigrationRequired(Boolean(data?.migrationRequired))
      setRecons(Array.isArray(data?.reconciliations) ? data.reconciliations : [])
      setCandidates(Array.isArray(data?.candidates) ? data.candidates : [])
      if (data?.summary && typeof data.summary === 'object') {
        setSummary(data.summary as SummaryData)
      }
    } catch (e) {
      if (!mountedRef.current || (ctrl.signal.aborted && e instanceof DOMException && e.name === 'AbortError')) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [storeId, date, rootCause])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const handleDryRun = async () => {
    if (running) return
    setRunning(true)
    setError(null)
    setBanner(null)
    try {
      const res = await fetch('/api/drive-thru/kore/reconciliation', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ action: 'run_reconciliation', storeId, businessDate: date, dryRun: true }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      const data = (await res.json().catch(() => null)) as Record<string, any> | null
      if (!mountedRef.current) return
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      setBanner(
        t('koreRecon.dryRunDone', {
          total: String(data?.summary?.totalRecords ?? 0),
          exact: String(data?.summary?.exactMatches ?? 0),
          candidates: String((data?.candidatesPreview || []).length),
        })
      )
    } catch (e) {
      if (!mountedRef.current) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mountedRef.current) setRunning(false)
    }
  }

  const handleReviewCandidate = async (
    id: string,
    decision: 'approve' | 'reject' | 'rollback'
  ) => {
    if (!isAdmin || busyId) return
    const confirmMsg =
      decision === 'approve'
        ? t('koreRecon.confirmApprove')
        : decision === 'reject'
          ? t('koreRecon.confirmReject')
          : t('koreRecon.confirmRollback')
    if (typeof window !== 'undefined' && !window.confirm(confirmMsg)) return

    setBusyId(id)
    setError(null)
    setBanner(null)
    try {
      const res = await fetch('/api/drive-thru/kore/reconciliation', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          action: 'review_candidate',
          id,
          decision,
          ...(decision === 'rollback' ? { rollbackReason: t('koreRecon.manualRollbackReason') } : {}),
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      const data = (await res.json().catch(() => null)) as Record<string, any> | null
      if (!mountedRef.current) return
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      setBanner(t('koreRecon.candidateUpdated'))
      await loadData()
    } catch (e) {
      if (!mountedRef.current) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mountedRef.current) setBusyId(null)
    }
  }

  const storeLabel = formatCustomerStoreName(storeId, language === 'en' ? 'en' : 'es')

  const causeLabel = (cause: string) => {
    const map: Record<string, string> = {
      exact_match: t('koreRecon.causeExact'),
      audio_snr_low: t('koreRecon.causeAudio'),
      asr_phonetic_miss: t('koreRecon.causeAsr'),
      modifier_scope_miss: t('koreRecon.causeModifier'),
      policy_gap: t('koreRecon.causePolicy'),
      cashier_override_or_upsell: t('koreRecon.causeCashier'),
      cart_logic_bug: t('koreRecon.causeCart'),
      unmatched_toast: t('koreRecon.causeUnmatchedToast'),
    }
    return map[cause] || cause
  }

  const riskLabel = (tier: CandidateRow['risk_tier']) => {
    if (tier === 'owner_approval') return t('koreRecon.tierOwner')
    if (tier === 'hardware_ops') return t('koreRecon.tierHardware')
    return t('koreRecon.tierCanary')
  }

  const statusLabel = (st: CandidateRow['status']) => {
    const map: Record<CandidateRow['status'], string> = {
      draft: t('koreRecon.statusDraft'),
      canary: t('koreRecon.statusCanary'),
      approved: t('koreRecon.statusApproved'),
      rejected: t('koreRecon.statusRejected'),
      rolled_back: t('koreRecon.statusRolledBack'),
    }
    return map[st] || st
  }

  const riskBadgeClass = (tier: CandidateRow['risk_tier']) => {
    if (tier === 'owner_approval') {
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
    }
    if (tier === 'hardware_ops') {
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
    }
    return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
  }

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-4">
      {/* Cabecera limpia nativa SM TEG */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3.5 border-b border-slate-200 dark:border-slate-800">
        <div className="flex items-start gap-3">
          <div className="bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl p-2.5 shrink-0">
            <GitCompare size={20} />
          </div>
          <div>
            <h3 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white">
              {t('koreRecon.title')}
            </h3>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              {t('koreRecon.subtitle', { store: storeLabel })}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleDryRun()}
            disabled={running}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs sm:text-sm font-bold disabled:opacity-60 cursor-pointer"
          >
            {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            <span>{running ? t('koreRecon.running') : t('koreRecon.dryRunBtn')}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw size={14} />
            <span>{t('koreRecon.refresh')}</span>
          </button>
        </div>
      </div>

      {/* Barra de filtros blanca legible */}
      <div className="bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <span>{t('koreRecon.dateLabel')}</span>
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 text-xs"
          />
        </label>
        <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <span>{t('koreRecon.rootCauseLabel')}</span>
          <select
            value={rootCause}
            onChange={(e) => setRootCause(e.target.value)}
            className="rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 text-xs"
          >
            <option value="all">{t('koreRecon.causeAll')}</option>
            <option value="exact_match">{t('koreRecon.causeExact')}</option>
            <option value="audio_snr_low">{t('koreRecon.causeAudio')}</option>
            <option value="asr_phonetic_miss">{t('koreRecon.causeAsr')}</option>
            <option value="modifier_scope_miss">{t('koreRecon.causeModifier')}</option>
            <option value="policy_gap">{t('koreRecon.causePolicy')}</option>
            <option value="cashier_override_or_upsell">{t('koreRecon.causeCashier')}</option>
            <option value="cart_logic_bug">{t('koreRecon.causeCart')}</option>
            <option value="unmatched_toast">{t('koreRecon.causeUnmatchedToast')}</option>
          </select>
        </label>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 bg-white dark:bg-slate-900 p-3">
          <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">{t('koreRecon.kpiRecords')}</p>
          <p className="text-xl font-black tabular-nums text-slate-900 dark:text-white mt-0.5">{summary.totalRecords}</p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">{t('koreRecon.kpiExactRate')}</p>
          <p className="text-xl font-black tabular-nums text-emerald-700 dark:text-emerald-300 mt-0.5">{summary.exactMatchRatePct}%</p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">{t('koreRecon.kpiDeltaUsd')}</p>
          <p className="text-xl font-black tabular-nums text-slate-900 dark:text-white mt-0.5">{formatUsd(summary.totalAbsDeltaCents)}</p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1">
            <Volume2 size={12} /> <span>{t('koreRecon.kpiAudioFlags')}</span>
          </p>
          <p className="text-xl font-black tabular-nums text-slate-900 dark:text-white mt-0.5">{summary.audioFlaggedCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <p className="text-[11px] font-semibold text-amber-700 dark:text-amber-400 flex items-center gap-1">
            <ShieldAlert size={12} /> <span>{t('koreRecon.kpiPendingCandidates')}</span>
          </p>
          <p className="text-xl font-black tabular-nums text-amber-700 dark:text-amber-300 mt-0.5">{summary.pendingCandidates}</p>
        </div>
      </div>

      {migrationRequired && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-3 py-2.5 text-xs sm:text-sm text-amber-800 dark:text-amber-200">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />
          <span>{t('koreRecon.migrationPending')}</span>
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 px-3 py-2 text-xs sm:text-sm text-rose-700 dark:text-rose-300">
          <XCircle size={16} className="shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {banner && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs sm:text-sm font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 size={16} className="shrink-0" />
          <span>{banner}</span>
        </div>
      )}

      {loading && recons.length === 0 && candidates.length === 0 ? (
        <SurpriseLoader size="sm" message={t('koreRecon.loading')} />
      ) : (
        <div className="relative space-y-4">
          {loading && <SurpriseLoader overlay size="sm" message={t('koreRecon.loading')} />}

          {/* Tabla de conciliaciones */}
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-bold">
                <tr>
                  <th className="px-3 py-2">{t('koreRecon.colSession')}</th>
                  <th className="px-3 py-2">{t('koreRecon.colCheck')}</th>
                  <th className="px-3 py-2 text-right">{t('koreRecon.colKoreUsd')}</th>
                  <th className="px-3 py-2 text-right">{t('koreRecon.colToastUsd')}</th>
                  <th className="px-3 py-2 text-right">{t('koreRecon.colDeltaUsd')}</th>
                  <th className="px-3 py-2">{t('koreRecon.colConfidence')}</th>
                  <th className="px-3 py-2">{t('koreRecon.colCause')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {recons.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-6 text-center text-slate-500 dark:text-slate-400">
                      {t('koreRecon.emptyRecons')}
                    </td>
                  </tr>
                ) : (
                  recons.map((r) => (
                    <tr key={r.id} className="bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-200">
                        {r.kore_session_id ? r.kore_session_id.slice(0, 8) : '—'}
                      </td>
                      <td className="px-3 py-2 text-slate-700 dark:text-slate-200">
                        {r.toast_check_number ? `#${r.toast_check_number}` : '—'}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-900 dark:text-white">
                        {formatUsd(r.kore_subtotal_cents)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-900 dark:text-white">
                        {formatUsd(r.toast_subtotal_cents)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums font-semibold text-slate-900 dark:text-white">
                        {formatUsd(r.subtotal_delta_cents)}
                      </td>
                      <td className="px-3 py-2 tabular-nums text-slate-700 dark:text-slate-300">
                        {Math.round(Number(r.match_confidence || 0) * 100)}%
                      </td>
                      <td className="px-3 py-2">
                        <span className="inline-block px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 font-semibold text-slate-700 dark:text-slate-200">
                          {causeLabel(r.root_cause)}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Cola de candidatos de auto-aprendizaje */}
          <div className="space-y-2.5">
            <h4 className="text-sm font-bold text-slate-900 dark:text-white">
              {t('koreRecon.candidatesTitle')}
            </h4>
            {candidates.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('koreRecon.emptyCandidates')}
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {candidates.map((c) => {
                  const title = language === 'en' ? c.title_en : c.title_es
                  const action = language === 'en' ? c.proposed_action_en : c.proposed_action_es
                  const busy = busyId === c.id
                  return (
                    <div
                      key={c.id}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-3.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`px-2 py-0.5 rounded-md border text-[11px] font-bold ${riskBadgeClass(c.risk_tier)}`}>
                          {riskLabel(c.risk_tier)}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                          {statusLabel(c.status)}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums">
                          {t('koreRecon.supportLabel', { count: String(c.support_count) })}
                        </span>
                      </div>
                      <p className="text-sm font-bold text-slate-900 dark:text-white">{title}</p>
                      <p className="text-xs text-slate-600 dark:text-slate-300">{action}</p>
                      {c.rollback_reason && (
                        <p className="text-xs text-rose-700 dark:text-rose-300">{c.rollback_reason}</p>
                      )}
                      {isAdmin && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {c.status !== 'approved' && c.risk_tier !== 'hardware_ops' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleReviewCandidate(c.id, 'approve')}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold disabled:opacity-60 cursor-pointer"
                            >
                              {busy ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                              <span>{t('koreRecon.approveBtn')}</span>
                            </button>
                          )}
                          {c.status !== 'rejected' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleReviewCandidate(c.id, 'reject')}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold hover:bg-slate-100 disabled:opacity-60 cursor-pointer"
                            >
                              <XCircle size={12} />
                              <span>{t('koreRecon.rejectBtn')}</span>
                            </button>
                          )}
                          {c.status === 'canary' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleReviewCandidate(c.id, 'rollback')}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-300 text-xs font-semibold hover:bg-rose-50 disabled:opacity-60 cursor-pointer"
                            >
                              <RotateCcw size={12} />
                              <span>{t('koreRecon.rollbackBtn')}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
