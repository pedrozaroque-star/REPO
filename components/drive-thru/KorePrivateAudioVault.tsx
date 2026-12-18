/**
 * @module components/drive-thru/KorePrivateAudioVault
 * @description Bóveda privada de audios reales de Drive-Thru (Torre 1 / Torre 2) exclusiva para Roque (admin)
 * (`roque@tacosgavilan.com`, `id = 47`) integrada dentro del mismo módulo `/drive-thru?tab=audios`.
 *
 * @businessRules
 * - **Exclusivo de Roque (admin)**: oculto en UI para cualquier otro usuario y protegido en backend con `403 Forbidden`
 *   en `GET /api/drive-thru/kore/audio-vault`.
 * - **Día laboral oficial Tacos Gavilan (`America/Los_Angeles`)**: `06:00 AM` a `05:59 AM` del día siguiente.
 * - **Diseño nativo SM TEG (claro)** + `<SurpriseLoader />` obligatorio + 100% bilingüe ES/EN vía `useLanguage()`.
 * - **Protección `ci_small`**: lista solo metadatos escalares por día laboral y genera la URL firmada de reproducción
 *   únicamente bajo demanda al hacer clic en un audio.
 *
 * @dataFlow
 * - `GET /api/drive-thru/kore/audio-vault?date=YYYY-MM-DD&storeId=6&lane=1|2|all` -> lista del día.
 * - `GET /api/drive-thru/kore/audio-vault?mode=play&audioPath=...&sessionId=...&pairedKoreId=...` -> signedUrl (1 h)
 *   + transcripción real en bocina + transcripción emparejada de Kore IA.
 *
 * @notes
 * - Por defecto abre en **#6 LA Central** · **Torre 1** · día laboral actual de California.
 */
'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Headphones,
  Play,
  RefreshCw,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Volume2,
  Download,
  Lock,
  Bot,
  Mic,
  Search,
  AlertCircle,
  Loader2,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'

export interface AudioVaultListItem {
  audioPath: string
  fileName: string
  sessionId: string | null
  lane: 1 | 2 | null
  recordedAtUtc: string
  timeLabelPt: string
  durationSec: number | null
  shadowOutcome: string | null
  shadowItems: number | null
  shadowTotalCents: number | null
  pairedKoreId: string | null
  pairedKoreOutcome: string | null
  pairedKoreItems: number | null
  pairedKoreTotalCents: number | null
  source: 'db+storage' | 'storage_only' | 'db_only'
}

interface TranscriptLine {
  role: string
  text: string
  at: string | null
}

interface ActiveAudioPlayback {
  item: AudioVaultListItem
  signedUrl: string
  downloadUrl: string
  recordingTranscript: TranscriptLine[]
  koreTranscript: TranscriptLine[]
}

const DT_STORE_OPTIONS = [
  { id: 6, label: '#6 LA Central' },
  { id: 3, label: '#3 West Covina' },
  { id: 10, label: '#10 La Puente' },
  { id: 12, label: '#12 Norwalk' },
  { id: 14, label: '#14 Lynwood' },
  { id: 15, label: '#15 South Gate' },
]

function getBusinessDatePacific(): string {
  const now = new Date()
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour || '0')
  const baseUtc = new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)))
  if (hour < 6) baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
  return baseUtc.toISOString().slice(0, 10)
}

function shiftIsoDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return dt.toISOString().slice(0, 10)
}

function formatCentsUsd(cents: number | null): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—'
  return `$${(cents / 100).toFixed(2)}`
}

export function isRoquePrivateAudioVaultViewer(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const raw = window.localStorage.getItem('teg_user')
    if (!raw) return false
    const parsed = JSON.parse(raw)
    const email = String(parsed?.email || '').trim().toLowerCase()
    const id = String(parsed?.id ?? '').trim()
    return email === 'roque@tacosgavilan.com' || id === '47'
  } catch {
    return false
  }
}

export default function KorePrivateAudioVault() {
  const { t } = useLanguage()
  const [date, setDate] = useState<string>(() => getBusinessDatePacific())
  const [storeId, setStoreId] = useState<number>(6)
  const [lane, setLane] = useState<'1' | '2' | 'all'>('1')
  const [search, setSearch] = useState<string>('')
  const [items, setItems] = useState<AudioVaultListItem[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [loadingAudioPath, setLoadingAudioPath] = useState<string | null>(null)
  const [downloadingAudioPath, setDownloadingAudioPath] = useState<string | null>(null)
  const [activePlayback, setActivePlayback] = useState<ActiveAudioPlayback | null>(null)
  const [playbackRate, setPlaybackRate] = useState<number>(1)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const listAbortRef = useRef<AbortController | null>(null)

  const getAuthHeaders = (): Record<string, string> => {
    const token = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  const fetchList = useCallback(async () => {
    listAbortRef.current?.abort()
    const ctrl = new AbortController()
    listAbortRef.current = ctrl
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(
        `/api/drive-thru/kore/audio-vault?date=${encodeURIComponent(date)}&storeId=${storeId}&lane=${lane}`,
        { headers: getAuthHeaders(), signal: ctrl.signal }
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setItems(Array.isArray(data.items) ? data.items : [])
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      setError(err?.message || t('drive_thru.audios_load_error'))
    } finally {
      if (!ctrl.signal.aborted) setLoading(false)
    }
  }, [date, storeId, lane, t])

  useEffect(() => {
    void fetchList()
    return () => listAbortRef.current?.abort()
  }, [fetchList])

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate
    }
  }, [playbackRate, activePlayback])

  const handlePlayItem = async (item: AudioVaultListItem) => {
    setLoadingAudioPath(item.audioPath)
    setError(null)
    try {
      const params = new URLSearchParams({
        mode: 'play',
        audioPath: item.audioPath,
      })
      if (item.sessionId) params.set('sessionId', item.sessionId)
      if (item.pairedKoreId) params.set('pairedKoreId', item.pairedKoreId)

      const res = await fetch(`/api/drive-thru/kore/audio-vault?${params.toString()}`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.signedUrl) {
        throw new Error(data?.error || t('drive_thru.audios_play_error'))
      }
      setActivePlayback({
        item,
        signedUrl: data.signedUrl,
        downloadUrl: data.downloadUrl || data.signedUrl,
        recordingTranscript: Array.isArray(data.recording?.transcript) ? data.recording.transcript : [],
        koreTranscript: Array.isArray(data.pairedKore?.transcript) ? data.pairedKore.transcript : [],
      })
    } catch (err: any) {
      setError(err?.message || t('drive_thru.audios_play_error'))
    } finally {
      setLoadingAudioPath(null)
    }
  }

  const handleDownloadItem = async (item: AudioVaultListItem) => {
    setDownloadingAudioPath(item.audioPath)
    setError(null)
    try {
      const params = new URLSearchParams({
        mode: 'download',
        audioPath: item.audioPath,
      })
      const res = await fetch(`/api/drive-thru/kore/audio-vault?${params.toString()}`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.downloadUrl) {
        throw new Error(data?.error || t('drive_thru.audios_play_error'))
      }
      const a = document.createElement('a')
      a.href = data.downloadUrl
      a.download = item.fileName
      a.rel = 'noopener noreferrer'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    } catch (err: any) {
      setError(err?.message || t('drive_thru.audios_play_error'))
    } finally {
      setDownloadingAudioPath(null)
    }
  }

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (it) =>
        it.fileName.toLowerCase().includes(q) ||
        it.timeLabelPt.toLowerCase().includes(q) ||
        (it.sessionId && it.sessionId.toLowerCase().includes(q)) ||
        (it.pairedKoreId && it.pairedKoreId.toLowerCase().includes(q)) ||
        (it.pairedKoreOutcome && it.pairedKoreOutcome.toLowerCase().includes(q))
    )
  }, [items, search])

  const outcomeBadge = (outcome: string | null) => {
    if (!outcome) return <span className="text-xs text-slate-400">—</span>
    if (outcome === 'confirmed') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800">
          {t('drive_thru.audios_status_confirmed')}
        </span>
      )
    }
    if (outcome === 'abandoned') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800">
          {t('drive_thru.audios_status_abandoned')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700">
        {outcome}
      </span>
    )
  }

  return (
    <div className="space-y-4">
      {/* Cabecera limpia estilo nativo SM TEG */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start gap-3">
            <div className="bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/60 rounded-xl p-2.5 shrink-0">
              <Headphones size={22} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white">
                  {t('drive_thru.audios_vault_title')}
                </h2>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900">
                  <Lock size={11} />
                  {t('drive_thru.audios_private_badge')}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {t('drive_thru.audios_vault_subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void fetchList()}
            disabled={loading}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            <span>{t('drive_thru.audios_refresh')}</span>
          </button>
        </div>

        {/* Barra de filtros blanca y 100% legible */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-4">
          {/* Fecha laboral */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDate((d) => shiftIsoDate(d, -1))}
              className="p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer"
              aria-label={t('drive_thru.audios_prev_day')}
            >
              <ChevronLeft size={16} />
            </button>
            <div className="relative flex-1">
              <Calendar size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="date"
                value={date}
                onChange={(e) => e.target.value && setDate(e.target.value)}
                className="w-full pl-8 pr-2.5 py-2 text-sm font-semibold rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
              />
            </div>
            <button
              type="button"
              onClick={() => setDate((d) => shiftIsoDate(d, 1))}
              className="p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer"
              aria-label={t('drive_thru.audios_next_day')}
            >
              <ChevronRight size={16} />
            </button>
          </div>

          {/* Sucursal */}
          <select
            value={storeId}
            onChange={(e) => setStoreId(Number(e.target.value))}
            className="w-full px-3 py-2 text-sm font-semibold rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
          >
            {DT_STORE_OPTIONS.map((st) => (
              <option key={st.id} value={st.id}>
                {st.label}
              </option>
            ))}
          </select>

          {/* Filtro Torre */}
          <div className="flex rounded-xl border border-slate-300 dark:border-slate-700 overflow-hidden bg-slate-50 dark:bg-slate-950 p-0.5">
            {(['1', '2', 'all'] as const).map((opt) => {
              const active = lane === opt
              const label =
                opt === '1'
                  ? t('drive_thru.audios_lane_1')
                  : opt === '2'
                    ? t('drive_thru.audios_lane_2')
                    : t('drive_thru.audios_lane_all')
              return (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setLane(opt)}
                  className={`flex-1 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer ${
                    active
                      ? 'bg-red-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>

          {/* Buscador */}
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('drive_thru.audios_search_placeholder')}
              className="w-full pl-8 pr-3 py-2 text-sm rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
            />
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2.5 p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-sm font-medium">
          <AlertCircle size={18} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Reproductor activo + transcripciones lado a lado */}
      {activePlayback && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-4 sm:p-5 shadow-2xs space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <Volume2 size={18} className="text-red-600" />
                <span className="text-base font-bold text-slate-900 dark:text-white">
                  {activePlayback.item.timeLabelPt}
                </span>
                <span className="px-2 py-0.5 rounded-md text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                  {activePlayback.item.lane === 2 ? t('drive_thru.audios_lane_2') : t('drive_thru.audios_lane_1')}
                </span>
                {activePlayback.item.durationSec !== null && (
                  <span className="text-xs font-semibold text-slate-500">
                    {activePlayback.item.durationSec}s
                  </span>
                )}
              </div>
              <p className="text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                {activePlayback.item.fileName}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {[1, 1.25, 1.5, 2].map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => setPlaybackRate(spd)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold border cursor-pointer transition-colors ${
                    playbackRate === spd
                      ? 'bg-red-600 text-white border-red-600'
                      : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {spd}×
                </button>
              ))}
              <a
                href={activePlayback.downloadUrl}
                download={activePlayback.item.fileName}
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50"
              >
                <Download size={13} />
                <span>{t('drive_thru.audios_download_wav')}</span>
              </a>
            </div>
          </div>

          <audio
            ref={audioRef}
            key={activePlayback.signedUrl}
            src={activePlayback.signedUrl}
            controls
            autoPlay
            onLoadedMetadata={() => {
              if (audioRef.current) audioRef.current.playbackRate = playbackRate
            }}
            className="w-full"
          />

          {/* Transcripciones lado a lado: Audio Real vs Kore IA */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-1">
            <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200 mb-2">
                <Mic size={14} className="text-red-600" />
                <span>{t('drive_thru.audios_real_transcript_title')}</span>
              </div>
              {activePlayback.recordingTranscript.length === 0 ? (
                <p className="text-xs text-slate-500">{t('drive_thru.audios_no_transcript')}</p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1 text-xs">
                  {activePlayback.recordingTranscript.map((line, idx) => (
                    <div key={idx} className="leading-relaxed">
                      <span
                        className={`font-bold mr-1.5 ${
                          line.role === 'customer'
                            ? 'text-blue-700 dark:text-blue-300'
                            : 'text-red-700 dark:text-red-300'
                        }`}
                      >
                        {line.role === 'customer' ? t('drive_thru.audios_role_customer') : t('drive_thru.audios_role_speaker')}:
                      </span>
                      <span className="text-slate-800 dark:text-slate-200">{line.text}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200 mb-2">
                <Bot size={14} className="text-red-600" />
                <span>{t('drive_thru.audios_kore_transcript_title')}</span>
              </div>
              {activePlayback.koreTranscript.length === 0 ? (
                <p className="text-xs text-slate-500">{t('drive_thru.audios_no_paired_kore')}</p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1 text-xs">
                  {activePlayback.koreTranscript.map((line, idx) => (
                    <div key={idx} className="leading-relaxed">
                      <span
                        className={`font-bold mr-1.5 ${
                          line.role === 'customer'
                            ? 'text-blue-700 dark:text-blue-300'
                            : line.role === 'tool'
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : line.role === 'kore'
                                ? 'text-red-700 dark:text-red-300'
                                : 'text-slate-500'
                        }`}
                      >
                        {line.role}:
                      </span>
                      <span className="text-slate-800 dark:text-slate-200">{line.text}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Listado de grabaciones */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <span className="text-sm font-bold text-slate-900 dark:text-white">
            {t('drive_thru.audios_count_label', { count: filteredItems.length })}
          </span>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {t('drive_thru.audios_business_day_hint')}
          </span>
        </div>

        {loading ? (
          <div className="p-8">
            <SurpriseLoader size="sm" message={t('drive_thru.audios_loading')} />
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            {t('drive_thru.audios_empty')}
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {filteredItems.map((item) => {
              const isSelected = activePlayback?.item.audioPath === item.audioPath
              const isBusy = loadingAudioPath === item.audioPath
              const isDownloading = downloadingAudioPath === item.audioPath
              return (
                <div
                  key={item.audioPath}
                  className={`px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 transition-colors ${
                    isSelected
                      ? 'bg-red-50/70 dark:bg-red-950/25'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <button
                      type="button"
                      onClick={() => void handlePlayItem(item)}
                      disabled={isBusy}
                      className={`inline-flex items-center justify-center w-9 h-9 rounded-xl shrink-0 transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-red-600 text-white'
                          : 'bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900 hover:bg-red-600 hover:text-white'
                      }`}
                      aria-label={t('drive_thru.audios_play_btn')}
                    >
                      {isBusy ? <RefreshCw size={15} className="animate-spin" /> : <Play size={15} className="ml-0.5" />}
                    </button>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-slate-900 dark:text-white">
                          {item.timeLabelPt}
                        </span>
                        <span className="px-1.5 py-0.5 rounded text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {item.lane === 2 ? t('drive_thru.audios_lane_2') : t('drive_thru.audios_lane_1')}
                        </span>
                        {item.durationSec !== null && (
                          <span className="text-xs font-semibold text-slate-500">{item.durationSec}s</span>
                        )}
                        {item.source === 'storage_only' && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                            WAV
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] font-mono text-slate-400 truncate mt-0.5">{item.fileName}</p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 sm:justify-end flex-wrap pl-12 sm:pl-0">
                    {item.pairedKoreId && (
                      <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                        <Bot size={13} className="text-red-600" />
                        {outcomeBadge(item.pairedKoreOutcome)}
                        {typeof item.pairedKoreItems === 'number' && (
                          <span className="font-semibold">{item.pairedKoreItems}x</span>
                        )}
                        {item.pairedKoreTotalCents !== null && (
                          <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                            {formatCentsUsd(item.pairedKoreTotalCents)}
                          </span>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDownloadItem(item)}
                      disabled={isDownloading}
                      title={t('drive_thru.audios_download_wav')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isDownloading ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                      <span>{t('drive_thru.audios_download_wav')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handlePlayItem(item)}
                      disabled={isBusy}
                      className="px-3 py-1.5 rounded-xl text-xs font-bold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isBusy ? t('drive_thru.audios_loading_short') : t('drive_thru.audios_listen_btn')}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
