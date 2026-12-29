/**
 * @module components/drive-thru/KorePrivateAudioVault
 * @description Bóveda privada de audios reales de Drive-Thru (Torre 1 / Torre 2) exclusiva para administradores
 * (`role === 'admin'`) integrada dentro del mismo módulo `/drive-thru?tab=audios`.
 *
 * @businessRules
 * - **Exclusivo de administradores (`admin`)**: oculto en UI para cualquier otro rol y protegido en backend con `403 Forbidden`
 *   en `GET /api/drive-thru/kore/audio-vault`.
 * - **Día laboral oficial Tacos Gavilan (`America/Los_Angeles`)**: `06:00 AM` a `05:59 AM` del día siguiente.
 * - **Diseño nativo SM TEG (claro)** + `<SurpriseLoader />` obligatorio + 100% bilingüe ES/EN vía `useLanguage()`.
 * - **UX tipo Master-Detail fijo (`lg:sticky`)**: al hacer clic en cualquier audio (incluso el último de la lista),
 *   el reproductor, las transcripciones sincronizadas (estilo *karaoke* con *auto-scroll* interno) y el ticket real
 *   registrado por la cajera en Toast POS permanecen fijos a la derecha sin regresar al inicio de la página.
 * - **Protección `ci_small`**: lista solo metadatos escalares y obtiene URL firmada + ticket Toast bajo demanda.
 *
 * @dataFlow
 * - `GET /api/drive-thru/kore/audio-vault?date=YYYY-MM-DD&storeId=6&lane=1|2|all` -> lista con `customerLang`,
 *   `customerGender` y `toastMatch` (`dt_orders`).
 * - `GET /api/drive-thru/kore/audio-vault?mode=play&audioPath=...&sessionId=...&pairedKoreId=...&toastOrderGuid=...&storeId=...`
 *   -> `signedUrl` (1h) + `recording` + `pairedKore` + `toastTicket` en vivo desde Toast POS.
 *
 * @notes
 * - Atajos de teclado activos fuera de inputs: `Space` (play/pausa), `←/→` (`±5 s`), `↑/↓` (audio anterior/siguiente).
 * - Clic en cualquier línea de transcripción salta el audio directamente a ese segundo.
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
  Receipt,
  CheckCircle2,
  ArrowUp,
  ArrowDown,
  User,
  Globe,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'

export interface ToastMatchSummary {
  orderGuid: string
  orderNumber: string | null
  openedAt: string | null
  closedAt: string | null
  netSales: number
  matchConfidence: 'exact' | 'probable' | 'time_only'
}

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
  shadowSubtotalCents: number | null
  pairedKoreId: string | null
  pairedKoreOutcome: string | null
  pairedKoreItems: number | null
  pairedKoreTotalCents: number | null
  pairedKoreSubtotalCents: number | null
  customerLang: 'es' | 'en' | 'mixed' | null
  customerGender: 'male' | 'female' | 'mixed' | 'unknown' | null
  toastMatch: ToastMatchSummary | null
  source: 'db+storage' | 'storage_only' | 'db_only'
}

interface TranscriptLine {
  role: string
  speaker?: string
  text: string
  at: string | null
  startSec?: number | null
  endSec?: number | null
}

interface OrderCartLine {
  name: string
  quantity: number
  lineTotalCents: number
  modifiers: string[]
  notes: string | null
}

interface ToastTicketDetail {
  orderGuid: string
  orderNumber: string | null
  openedAt: string | null
  closedAt: string | null
  cashierName: string | null
  diningOptionGuid: string | null
  voided: boolean
  items: Array<{
    name: string
    quantity: number
    priceDollars: number
    preDiscountDollars: number
    voided: boolean
    modifiers: string[]
  }>
  grossSalesDollars: number
  discountsDollars: number
  netSalesDollars: number
  taxDollars: number
  totalDollars: number
  tipsDollars: number
}

interface ActiveAudioPlayback {
  item: AudioVaultListItem
  signedUrl: string
  downloadUrl: string
  recordingStartedAt: string | null
  recordingSummary: string | null
  recordingTranscript: TranscriptLine[]
  recordingLines: OrderCartLine[]
  koreStartedAt: string | null
  koreTranscript: TranscriptLine[]
  koreLines: OrderCartLine[]
  koreSubtotalCents: number | null
  koreTaxCents: number | null
  koreDiscountCents: number
  koreTotalCents: number | null
  toastTicket: ToastTicketDetail | null
}

interface TimedCue {
  startSec: number
  endSec: number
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

function formatCentsUsd(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—'
  return `$${(cents / 100).toFixed(2)}`
}

function formatDollarsUsd(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—'
  return `$${val.toFixed(2)}`
}

function formatPtShortTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date(iso))
  } catch {
    return iso
  }
}

function formatSecBadge(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

/**
 * Calcula los tiempos `[startSec, endSec]` de cada línea de transcripción para el resaltado *karaoke*.
 * - Usa `startSec`/`endSec` reales si existen (audios nuevos de `shadow-ingest`).
 * - Usa diferencias reales `at - anchorIso` si no son sintéticas uniformes (ej. logs reales de Kore IA).
 * - Si los timestamps fueron sintéticos (`idx * 2s` en backfill), reparte inteligentemente según longitud del texto
 *   sobre la duración activa real del audio.
 */
function buildTranscriptCues(
  lines: TranscriptLine[],
  durationSec: number,
  anchorIso: string | null,
  preferRealAt: boolean
): TimedCue[] {
  if (lines.length === 0) return []
  const safeDur = Math.max(4, durationSec || lines.length * 3)

  const hasExplicitStartSec = lines.some((l) => typeof l.startSec === 'number' && Number.isFinite(l.startSec) && (l.startSec || 0) >= 0)
  if (hasExplicitStartSec) {
    return lines.map((l, i) => {
      const start = typeof l.startSec === 'number' && Number.isFinite(l.startSec) ? Math.max(0, l.startSec) : (i / lines.length) * safeDur
      const nextStart =
        i + 1 < lines.length && typeof lines[i + 1].startSec === 'number'
          ? Math.max(start + 0.5, Number(lines[i + 1].startSec))
          : typeof l.endSec === 'number' && Number.isFinite(l.endSec)
            ? Math.max(start + 0.5, l.endSec)
            : Math.min(safeDur, start + 3.5)
      return { startSec: start, endSec: nextStart }
    })
  }

  if (preferRealAt && anchorIso) {
    const anchorMs = Date.parse(anchorIso)
    const parsedMs = lines.map((l) => (l.at ? Date.parse(l.at) : NaN))
    const validCount = parsedMs.filter((ms) => Number.isFinite(ms)).length
    if (Number.isFinite(anchorMs) && validCount >= Math.ceil(lines.length * 0.7)) {
      const deltas = parsedMs.map((ms) => (Number.isFinite(ms) ? Math.max(0, (ms - anchorMs) / 1000) : null))
      // Detectar espaciado sintético uniforme exacto de 2.0s (backfill)
      const diffs: number[] = []
      for (let i = 1; i < deltas.length; i++) {
        if (deltas[i] !== null && deltas[i - 1] !== null) diffs.push(Math.abs((deltas[i] as number) - (deltas[i - 1] as number)))
      }
      const isUniformSynthetic = diffs.length >= 2 && diffs.every((d) => Math.abs(d - 2) < 0.05)
      if (!isUniformSynthetic) {
        const starts = deltas.map((d, i) => (d !== null ? Math.min(safeDur, d) : (i / lines.length) * safeDur))
        return starts.map((st, i) => ({
          startSec: st,
          endSec: i + 1 < starts.length ? Math.max(st + 0.4, starts[i + 1]) : safeDur,
        }))
      }
    }
  }

  // Distribución proporcional ponderada por caracteres + pausa natural de cambio de hablante
  const leadPad = Math.min(3, safeDur * 0.04)
  const tailPad = Math.min(18, safeDur * 0.14)
  const activeSpan = Math.max(3, safeDur - leadPad - tailPad)
  const weights = lines.map((l) => Math.max(10, Math.min(180, l.text.length)) + 14)
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1
  let cursor = leadPad
  return weights.map((w) => {
    const slice = (w / totalWeight) * activeSpan
    const cue = { startSec: cursor, endSec: cursor + slice }
    cursor += slice
    return cue
  })
}

function findActiveCueIndex(cues: TimedCue[], currentTime: number): number {
  if (cues.length === 0) return -1
  if (currentTime < cues[0].startSec) return 0
  for (let i = cues.length - 1; i >= 0; i--) {
    if (currentTime >= cues[i].startSec) return i
  }
  return 0
}

export function isAdminPrivateAudioVaultViewer(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const raw = window.localStorage.getItem('teg_user')
    if (!raw) return false
    const parsed = JSON.parse(raw)
    return String(parsed?.role || '').trim().toLowerCase() === 'admin'
  } catch {
    return false
  }
}

export default function KorePrivateAudioVault() {
  const { t } = useLanguage()
  const [date, setDate] = useState<string>(() => getBusinessDatePacific())
  const [storeId, setStoreId] = useState<number>(6)
  const [lane, setLane] = useState<'1' | '2' | 'all'>('1')
  const [langFilter, setLangFilter] = useState<'all' | 'es' | 'en' | 'mixed'>('all')
  const [genderFilter, setGenderFilter] = useState<'all' | 'male' | 'female' | 'mixed'>('all')
  const [search, setSearch] = useState<string>('')
  const [items, setItems] = useState<AudioVaultListItem[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [loadingAudioPath, setLoadingAudioPath] = useState<string | null>(null)
  const [downloadingAudioPath, setDownloadingAudioPath] = useState<string | null>(null)
  const [activePlayback, setActivePlayback] = useState<ActiveAudioPlayback | null>(null)
  const [playbackRate, setPlaybackRate] = useState<number>(1)
  const [autoScroll, setAutoScroll] = useState<boolean>(true)
  const [autoPlayNext, setAutoPlayNext] = useState<boolean>(false)
  const [currentTime, setCurrentTime] = useState<number>(0)
  const [audioDuration, setAudioDuration] = useState<number>(0)
  const [isPlaying, setIsPlaying] = useState<boolean>(false)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const realBoxRef = useRef<HTMLDivElement | null>(null)
  const koreBoxRef = useRef<HTMLDivElement | null>(null)
  const realLineRefs = useRef<Array<HTMLButtonElement | null>>([])
  const koreLineRefs = useRef<Array<HTMLButtonElement | null>>([])
  const listAbortRef = useRef<AbortController | null>(null)
  const playerPanelRef = useRef<HTMLDivElement | null>(null)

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

  // Seguimiento fluido de currentTime con requestAnimationFrame mientras reproduce
  useEffect(() => {
    if (!isPlaying) return
    let rafId = 0
    const tick = () => {
      const el = audioRef.current
      if (el) setCurrentTime(el.currentTime)
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [isPlaying])

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    return items.filter((it) => {
      if (langFilter !== 'all' && it.customerLang !== langFilter) return false
      if (genderFilter !== 'all' && it.customerGender !== genderFilter) return false
      if (!q) return true
      return (
        it.fileName.toLowerCase().includes(q) ||
        it.timeLabelPt.toLowerCase().includes(q) ||
        (it.sessionId && it.sessionId.toLowerCase().includes(q)) ||
        (it.pairedKoreId && it.pairedKoreId.toLowerCase().includes(q)) ||
        (it.toastMatch?.orderNumber && it.toastMatch.orderNumber.toLowerCase().includes(q)) ||
        (it.pairedKoreOutcome && it.pairedKoreOutcome.toLowerCase().includes(q))
      )
    })
  }, [items, search, langFilter, genderFilter])

  const activeIndex = useMemo(() => {
    if (!activePlayback) return -1
    return filteredItems.findIndex((x) => x.audioPath === activePlayback.item.audioPath)
  }, [filteredItems, activePlayback])

  const handlePlayItem = useCallback(
    async (item: AudioVaultListItem, opts?: { scrollMobile?: boolean }) => {
      setLoadingAudioPath(item.audioPath)
      setError(null)
      setCurrentTime(0)
      setIsPlaying(false)
      try {
        const params = new URLSearchParams({
          mode: 'play',
          audioPath: item.audioPath,
          storeId: String(storeId),
        })
        if (item.sessionId) params.set('sessionId', item.sessionId)
        if (item.pairedKoreId) params.set('pairedKoreId', item.pairedKoreId)
        if (item.toastMatch?.orderGuid) params.set('toastOrderGuid', item.toastMatch.orderGuid)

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
          recordingStartedAt: data.recording?.startedAt || item.recordedAtUtc || null,
          recordingSummary: data.recording?.summary || null,
          recordingTranscript: Array.isArray(data.recording?.transcript) ? data.recording.transcript : [],
          recordingLines: Array.isArray(data.recording?.lines) ? data.recording.lines : [],
          koreStartedAt: data.pairedKore?.startedAt || data.pairedKore?.createdAt || item.recordedAtUtc || null,
          koreTranscript: Array.isArray(data.pairedKore?.transcript) ? data.pairedKore.transcript : [],
          koreLines: Array.isArray(data.pairedKore?.lines) ? data.pairedKore.lines : [],
          koreSubtotalCents: data.pairedKore?.subtotalCents ?? null,
          koreTaxCents: data.pairedKore?.taxCents ?? null,
          koreDiscountCents: Number(data.pairedKore?.discountCents || 0),
          koreTotalCents: data.pairedKore?.totalCents ?? null,
          toastTicket: data.toastTicket || null,
        })
        setAudioDuration(item.durationSec || 0)
        if (opts?.scrollMobile && typeof window !== 'undefined' && window.innerWidth < 1024) {
          playerPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
      } catch (err: any) {
        setError(err?.message || t('drive_thru.audios_play_error'))
      } finally {
        setLoadingAudioPath(null)
      }
    },
    [storeId, t]
  )

  const handleSelectRelative = useCallback(
    (delta: number) => {
      if (filteredItems.length === 0) return
      const nextIdx =
        activeIndex < 0
          ? 0
          : Math.max(0, Math.min(filteredItems.length - 1, activeIndex + delta))
      if (nextIdx !== activeIndex || activeIndex < 0) {
        void handlePlayItem(filteredItems[nextIdx])
      }
    },
    [activeIndex, filteredItems, handlePlayItem]
  )

  // Atajos de teclado (Space = play/pause, ←/→ = ±5s, ↑/↓ = anterior/siguiente audio)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName || ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.code === 'Space' && audioRef.current) {
        e.preventDefault()
        if (audioRef.current.paused) void audioRef.current.play()
        else audioRef.current.pause()
      } else if (e.key === 'ArrowLeft' && audioRef.current) {
        e.preventDefault()
        audioRef.current.currentTime = Math.max(0, audioRef.current.currentTime - 5)
      } else if (e.key === 'ArrowRight' && audioRef.current) {
        e.preventDefault()
        audioRef.current.currentTime = Math.min(audioRef.current.duration || 9999, audioRef.current.currentTime + 5)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        handleSelectRelative(1)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        handleSelectRelative(-1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleSelectRelative])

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

  const effectiveDuration = audioDuration || activePlayback?.item.durationSec || 60

  const realCues = useMemo(
    () =>
      activePlayback
        ? buildTranscriptCues(activePlayback.recordingTranscript, effectiveDuration, activePlayback.recordingStartedAt, false)
        : [],
    [activePlayback, effectiveDuration]
  )

  const koreCues = useMemo(
    () =>
      activePlayback
        ? buildTranscriptCues(activePlayback.koreTranscript, effectiveDuration, activePlayback.item.recordedAtUtc, true)
        : [],
    [activePlayback, effectiveDuration]
  )

  const activeRealIdx = useMemo(() => findActiveCueIndex(realCues, currentTime), [realCues, currentTime])
  const activeKoreIdx = useMemo(() => findActiveCueIndex(koreCues, currentTime), [koreCues, currentTime])

  // Auto-scroll únicamente DENTRO del cuadro de transcripción (jamás mueve el scroll de la página)
  useEffect(() => {
    if (!autoScroll || activeRealIdx < 0) return
    const container = realBoxRef.current
    const el = realLineRefs.current[activeRealIdx]
    if (!container || !el) return
    const targetTop = el.offsetTop - container.clientHeight / 2 + el.clientHeight / 2
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
  }, [activeRealIdx, autoScroll])

  useEffect(() => {
    if (!autoScroll || activeKoreIdx < 0) return
    const container = koreBoxRef.current
    const el = koreLineRefs.current[activeKoreIdx]
    if (!container || !el) return
    const targetTop = el.offsetTop - container.clientHeight / 2 + el.clientHeight / 2
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
  }, [activeKoreIdx, autoScroll])

  const seekTo = (sec: number) => {
    const el = audioRef.current
    if (!el) return
    const clamped = Math.max(0, Math.min(el.duration || effectiveDuration, sec))
    el.currentTime = clamped
    setCurrentTime(clamped)
    if (el.paused) void el.play().catch(() => undefined)
  }

  const outcomeBadge = (outcome: string | null) => {
    if (!outcome) return <span className="text-[11px] text-slate-400">—</span>
    if (outcome === 'confirmed') {
      return (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800">
          {t('drive_thru.audios_status_confirmed')}
        </span>
      )
    }
    if (outcome === 'abandoned') {
      return (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800">
          {t('drive_thru.audios_status_abandoned')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700">
        {outcome}
      </span>
    )
  }

  const genderBadge = (g: AudioVaultListItem['customerGender']) => {
    if (g === 'male') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800">
          <User size={10} />
          {t('drive_thru.audios_gender_male')}
        </span>
      )
    }
    if (g === 'female') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800">
          <User size={10} />
          {t('drive_thru.audios_gender_female')}
        </span>
      )
    }
    if (g === 'mixed') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-violet-50 text-violet-700 border border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-800">
          <User size={10} />
          {t('drive_thru.audios_gender_mixed')}
        </span>
      )
    }
    return <span className="text-[11px] text-slate-400">{t('drive_thru.audios_gender_unknown')}</span>
  }

  const langBadge = (l: AudioVaultListItem['customerLang']) => {
    if (!l) return <span className="text-[11px] text-slate-400">—</span>
    const label =
      l === 'en'
        ? t('drive_thru.audios_lang_en')
        : l === 'mixed'
          ? t('drive_thru.audios_lang_mixed')
          : t('drive_thru.audios_lang_es')
    const cls =
      l === 'en'
        ? 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800'
        : l === 'mixed'
          ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
          : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
    return (
      <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold border ${cls}`}>
        <Globe size={9} />
        {label}
      </span>
    )
  }

  const toastVsKoreDiff = useMemo(() => {
    if (!activePlayback?.toastTicket || activePlayback.koreSubtotalCents === null) return null
    const toastNet = activePlayback.toastTicket.netSalesDollars
    const koreSub = (activePlayback.koreSubtotalCents - activePlayback.koreDiscountCents) / 100
    const diff = Number((toastNet - koreSub).toFixed(2))
    return { diff, isMatch: Math.abs(diff) <= 0.05 }
  }, [activePlayback])

  return (
    <div className="space-y-4">
      {/* Cabecera limpia estilo nativo SM TEG */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3.5 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start gap-3">
            <div className="bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/60 rounded-xl p-2.5 shrink-0">
              <Headphones size={20} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-bold text-slate-900 dark:text-white">
                  {t('drive_thru.audios_vault_title')}
                </h2>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900">
                  <Lock size={11} />
                  {t('drive_thru.audios_private_badge')}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                {t('drive_thru.audios_vault_subtitle')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden xl:inline text-[11px] text-slate-400">{t('drive_thru.audios_shortcuts_hint')}</span>
            <button
              type="button"
              onClick={() => void fetchList()}
              disabled={loading}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              <span>{t('drive_thru.audios_refresh')}</span>
            </button>
          </div>
        </div>

        {/* Filtros claros, naturales y sin amontonarse */}
        <div className="flex flex-wrap items-center gap-2.5 pt-3.5">
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setDate((d) => shiftIsoDate(d, -1))}
              className="p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer"
              aria-label={t('drive_thru.audios_prev_day')}
            >
              <ChevronLeft size={14} />
            </button>
            <div className="relative w-[152px]">
              <Calendar size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="date"
                value={date}
                onChange={(e) => e.target.value && setDate(e.target.value)}
                className="w-full pl-8 pr-2 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
              />
            </div>
            <button
              type="button"
              onClick={() => setDate((d) => shiftIsoDate(d, 1))}
              className="p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer"
              aria-label={t('drive_thru.audios_next_day')}
            >
              <ChevronRight size={14} />
            </button>
          </div>

          <select
            value={storeId}
            onChange={(e) => setStoreId(Number(e.target.value))}
            className="px-3 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 min-w-[160px]"
          >
            {DT_STORE_OPTIONS.map((st) => (
              <option key={st.id} value={st.id}>
                {st.label}
              </option>
            ))}
          </select>

          <div className="flex rounded-xl border border-slate-300 dark:border-slate-700 overflow-hidden bg-slate-50 dark:bg-slate-950 p-0.5 shrink-0">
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
                  className={`px-3.5 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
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

          <select
            value={langFilter}
            onChange={(e) => setLangFilter(e.target.value as 'all' | 'es' | 'en' | 'mixed')}
            className="px-3 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 min-w-[140px]"
          >
            <option value="all">{t('drive_thru.audios_lang_all')}</option>
            <option value="es">{t('drive_thru.audios_lang_es')}</option>
            <option value="en">{t('drive_thru.audios_lang_en')}</option>
            <option value="mixed">{t('drive_thru.audios_lang_mixed')}</option>
          </select>

          <select
            value={genderFilter}
            onChange={(e) => setGenderFilter(e.target.value as 'all' | 'male' | 'female' | 'mixed')}
            className="px-3 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 min-w-[145px]"
          >
            <option value="all">{t('drive_thru.audios_gender_all')}</option>
            <option value="male">{t('drive_thru.audios_gender_male')}</option>
            <option value="female">{t('drive_thru.audios_gender_female')}</option>
            <option value="mixed">{t('drive_thru.audios_gender_mixed')}</option>
          </select>

          <div className="relative flex-1 min-w-[210px]">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('drive_thru.audios_search_placeholder')}
              className="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
            />
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2.5 p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-medium">
          <AlertCircle size={16} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Diseño Master-Detail amplio: Lista compacta izquierda + Reproductor Studio FIJO (sticky) derecha */}
      <div className="grid grid-cols-1 lg:grid-cols-[420px_minmax(0,1fr)] xl:grid-cols-[470px_minmax(0,1fr)] gap-4 items-start">
        {/* COLUMNA IZQUIERDA: Tabla limpia y espaciosa con Idioma, Voz y Toast # */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
          <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-900 dark:text-white">
              {t('drive_thru.audios_count_label', { count: filteredItems.length })}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('drive_thru.audios_business_day_hint')}
            </span>
          </div>

          {loading ? (
            <div className="p-8">
              <SurpriseLoader size="sm" message={t('drive_thru.audios_loading')} />
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              {t('drive_thru.audios_empty')}
            </div>
          ) : (
            <div className="max-h-[calc(100dvh-210px)] overflow-y-auto">
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800/95 border-b border-slate-200 dark:border-slate-700 text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="py-2.5 pl-3.5 pr-2">{t('drive_thru.audios_col_time')}</th>
                    <th className="py-2.5 px-2 text-center">{t('drive_thru.audios_col_lang')}</th>
                    <th className="py-2.5 px-2 text-center">{t('drive_thru.audios_col_gender')}</th>
                    <th className="py-2.5 pl-2 pr-3.5 text-right">{t('drive_thru.audios_col_orders')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredItems.map((item) => {
                    const isSelected = activePlayback?.item.audioPath === item.audioPath
                    const isBusy = loadingAudioPath === item.audioPath
                    const isDownloading = downloadingAudioPath === item.audioPath
                    return (
                      <tr
                        key={item.audioPath}
                        title={item.fileName}
                        onClick={() => void handlePlayItem(item, { scrollMobile: true })}
                        className={`group cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-red-50/90 dark:bg-red-950/30 border-l-4 border-l-red-600'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 border-l-4 border-l-transparent'
                        }`}
                      >
                        <td className="py-2.5 pl-2.5 pr-2 align-middle">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span
                              className={`inline-flex items-center justify-center w-8 h-8 rounded-xl shrink-0 transition-colors ${
                                isSelected
                                  ? 'bg-red-600 text-white shadow-2xs'
                                  : 'bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900 group-hover:bg-red-600 group-hover:text-white'
                              }`}
                            >
                              {isBusy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} className="ml-0.5" />}
                            </span>
                            <div className="min-w-0">
                              <div className="text-[13px] font-bold text-slate-900 dark:text-white whitespace-nowrap leading-tight">
                                {item.timeLabelPt}
                              </div>
                              <div className="flex items-center gap-1.5 mt-0.5 text-[11px] font-medium text-slate-500">
                                <span>
                                  T{item.lane === 2 ? '2' : '1'}
                                  {item.durationSec !== null ? ` · ${item.durationSec}s` : ''}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void handleDownloadItem(item)
                                  }}
                                  disabled={isDownloading}
                                  title={t('drive_thru.audios_download_wav')}
                                  className="text-slate-400 hover:text-red-600 dark:hover:text-red-400 p-0.5 transition-colors"
                                >
                                  {isDownloading ? <Loader2 size={11} className="animate-spin" /> : <Download size={11} />}
                                </button>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-1.5 text-center align-middle whitespace-nowrap">
                          {langBadge(item.customerLang)}
                        </td>
                        <td className="py-2.5 px-1.5 text-center align-middle whitespace-nowrap">
                          {genderBadge(item.customerGender)}
                        </td>
                        <td className="py-2.5 pl-2 pr-3.5 text-right align-middle">
                          <div className="flex flex-col items-end gap-1">
                            {item.pairedKoreId ? (
                              <div className="flex items-center gap-1.5 whitespace-nowrap">
                                {outcomeBadge(item.pairedKoreOutcome)}
                                {item.pairedKoreTotalCents !== null && (
                                  <span className="text-xs font-mono font-bold text-slate-900 dark:text-slate-100">
                                    {formatCentsUsd(item.pairedKoreTotalCents)}
                                  </span>
                                )}
                              </div>
                            ) : item.shadowTotalCents !== null ? (
                              <span className="text-xs font-mono font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                {formatCentsUsd(item.shadowTotalCents)}
                              </span>
                            ) : null}
                            {item.toastMatch && (
                              <span
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-bold whitespace-nowrap ${
                                  item.toastMatch.matchConfidence === 'exact'
                                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                    : item.toastMatch.matchConfidence === 'probable'
                                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                                }`}
                              >
                                <Receipt size={10} />#{item.toastMatch.orderNumber || '?'} ${item.toastMatch.netSales.toFixed(2)}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* COLUMNA DERECHA FIJA (sticky): Reproductor amplio + Karaoke + Ticket Real Toast POS */}
        <div
          ref={playerPanelRef}
          className="lg:sticky lg:top-3 self-start space-y-3 min-w-0"
        >
          {loadingAudioPath && !activePlayback ? (
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-10 shadow-2xs">
              <SurpriseLoader size="sm" message={t('drive_thru.audios_loading')} />
            </div>
          ) : !activePlayback ? (
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-10 text-center space-y-2 shadow-2xs">
              <Headphones size={28} className="mx-auto text-slate-300 dark:text-slate-600" />
              <p className="text-sm font-semibold text-slate-700 dark:text-slate-300">
                {t('drive_thru.audios_select_prompt')}
              </p>
              <p className="text-xs text-slate-400">{t('drive_thru.audios_shortcuts_hint')}</p>
            </div>
          ) : (
            <div className="relative bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-4 shadow-2xs space-y-3">
              {loadingAudioPath && (
                <div className="absolute inset-0 z-20 rounded-2xl overflow-hidden">
                  <SurpriseLoader overlay size="sm" message={t('drive_thru.audios_loading_short')} />
                </div>
              )}

              {/* Encabezado reproductor + controles de navegación en 1 sola línea limpia */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Volume2 size={18} className="text-red-600 shrink-0" />
                    <span className="text-base font-bold text-slate-900 dark:text-white whitespace-nowrap">
                      {activePlayback.item.timeLabelPt}
                    </span>
                    <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap">
                      {activePlayback.item.lane === 2 ? t('drive_thru.audios_lane_2') : t('drive_thru.audios_lane_1')}
                    </span>
                    {langBadge(activePlayback.item.customerLang)}
                    {genderBadge(activePlayback.item.customerGender)}
                    <span className="text-xs font-mono font-semibold text-slate-500 whitespace-nowrap">
                      {formatSecBadge(currentTime)} / {formatSecBadge(effectiveDuration)}
                    </span>
                  </div>
                  <p className="text-[11px] font-mono text-slate-400 truncate mt-0.5">
                    {activePlayback.item.fileName}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                  <button
                    type="button"
                    onClick={() => handleSelectRelative(-1)}
                    disabled={activeIndex <= 0}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold whitespace-nowrap bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                  >
                    <ArrowUp size={12} />
                    {t('drive_thru.audios_prev_audio')}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSelectRelative(1)}
                    disabled={activeIndex < 0 || activeIndex >= filteredItems.length - 1}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold whitespace-nowrap bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                  >
                    <ArrowDown size={12} />
                    {t('drive_thru.audios_next_audio')}
                  </button>
                  <div className="h-5 w-px bg-slate-200 dark:bg-slate-700 mx-0.5 hidden sm:block" />
                  {[1, 1.25, 1.5, 2].map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      onClick={() => setPlaybackRate(spd)}
                      className={`px-2 py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer transition-colors whitespace-nowrap ${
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
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold whitespace-nowrap bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50"
                  >
                    <Download size={12} />
                    WAV
                  </a>
                </div>
              </div>

              <audio
                ref={audioRef}
                key={activePlayback.signedUrl}
                src={activePlayback.signedUrl}
                controls
                autoPlay
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget
                  el.playbackRate = playbackRate
                  if (Number.isFinite(el.duration) && el.duration > 0) {
                    setAudioDuration(el.duration)
                  }
                }}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onEnded={() => {
                  setIsPlaying(false)
                  if (autoPlayNext && activeIndex >= 0 && activeIndex < filteredItems.length - 1) {
                    void handlePlayItem(filteredItems[activeIndex + 1])
                  }
                }}
                className="w-full h-10"
              />

              {/* Controles de sincronización karaoke */}
              <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-500">
                <span>{t('drive_thru.audios_seek_hint')}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAutoScroll((v) => !v)}
                    className={`px-2 py-0.5 rounded-full font-bold border cursor-pointer ${
                      autoScroll
                        ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800'
                        : 'bg-white text-slate-500 border-slate-300 dark:bg-slate-950 dark:border-slate-700'
                    }`}
                  >
                    {t('drive_thru.audios_autoscroll')}: {autoScroll ? 'ON' : 'OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setAutoPlayNext((v) => !v)}
                    className={`px-2 py-0.5 rounded-full font-bold border cursor-pointer ${
                      autoPlayNext
                        ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800'
                        : 'bg-white text-slate-500 border-slate-300 dark:bg-slate-950 dark:border-slate-700'
                    }`}
                  >
                    {t('drive_thru.audios_autoplay')}: {autoPlayNext ? 'ON' : 'OFF'}
                  </button>
                </div>
              </div>

              {/* Transcripciones sincronizadas lado a lado (karaoke + auto-scroll interno) */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {/* Audio Real en Bocina */}
                <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="flex items-center justify-between gap-1 text-xs font-bold text-slate-700 dark:text-slate-200 mb-2 px-1">
                    <span className="inline-flex items-center gap-1.5">
                      <Mic size={13} className="text-red-600" />
                      {t('drive_thru.audios_real_transcript_title')}
                    </span>
                    <span className="text-[10px] font-normal text-slate-400">
                      {activePlayback.recordingTranscript.length}
                    </span>
                  </div>
                  {activePlayback.recordingTranscript.length === 0 ? (
                    <p className="text-xs text-slate-500 px-1">{t('drive_thru.audios_no_transcript')}</p>
                  ) : (
                    <div
                      ref={realBoxRef}
                      className="space-y-1 max-h-[300px] overflow-y-auto pr-1.5 text-[13px] scroll-smooth"
                    >
                      {activePlayback.recordingTranscript.map((line, idx) => {
                        const isActive = idx === activeRealIdx
                        const cue = realCues[idx]
                        return (
                          <button
                            key={idx}
                            ref={(el) => {
                              realLineRefs.current[idx] = el
                            }}
                            type="button"
                            onClick={() => cue && seekTo(cue.startSec)}
                            className={`w-full text-left px-2 py-1 rounded-lg transition-colors cursor-pointer leading-snug ${
                              isActive
                                ? 'bg-red-100/90 dark:bg-red-950/60 border-l-4 border-l-red-600 font-semibold text-slate-900 dark:text-white shadow-2xs'
                                : 'hover:bg-white/80 dark:hover:bg-slate-700/40 text-slate-700 dark:text-slate-300 border-l-4 border-l-transparent'
                            }`}
                          >
                            <span className="text-[10px] font-mono text-slate-400 mr-1.5">
                              {cue ? formatSecBadge(cue.startSec) : ''}
                            </span>
                            <span
                              className={`font-bold mr-1 ${
                                line.role === 'customer'
                                  ? 'text-blue-700 dark:text-blue-300'
                                  : 'text-red-700 dark:text-red-300'
                              }`}
                            >
                              {line.role === 'customer' ? t('drive_thru.audios_role_customer') : t('drive_thru.audios_role_speaker')}:
                            </span>
                            <span>{line.text}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Lo que escuchó Kore IA */}
                <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="flex items-center justify-between gap-1 text-xs font-bold text-slate-700 dark:text-slate-200 mb-2 px-1">
                    <span className="inline-flex items-center gap-1.5">
                      <Bot size={13} className="text-red-600" />
                      {t('drive_thru.audios_kore_transcript_title')}
                    </span>
                    <span className="text-[10px] font-normal text-slate-400">
                      {activePlayback.koreTranscript.length}
                    </span>
                  </div>
                  {activePlayback.koreTranscript.length === 0 ? (
                    <p className="text-xs text-slate-500 px-1">{t('drive_thru.audios_no_paired_kore')}</p>
                  ) : (
                    <div
                      ref={koreBoxRef}
                      className="space-y-1 max-h-[300px] overflow-y-auto pr-1.5 text-[13px] scroll-smooth"
                    >
                      {activePlayback.koreTranscript.map((line, idx) => {
                        const isActive = idx === activeKoreIdx
                        const cue = koreCues[idx]
                        return (
                          <button
                            key={idx}
                            ref={(el) => {
                              koreLineRefs.current[idx] = el
                            }}
                            type="button"
                            onClick={() => cue && seekTo(cue.startSec)}
                            className={`w-full text-left px-2 py-1 rounded-lg transition-colors cursor-pointer leading-snug ${
                              isActive
                                ? 'bg-red-100/90 dark:bg-red-950/60 border-l-4 border-l-red-600 font-semibold text-slate-900 dark:text-white shadow-2xs'
                                : 'hover:bg-white/80 dark:hover:bg-slate-700/40 text-slate-700 dark:text-slate-300 border-l-4 border-l-transparent'
                            }`}
                          >
                            <span className="text-[10px] font-mono text-slate-400 mr-1.5">
                              {cue ? formatSecBadge(cue.startSec) : ''}
                            </span>
                            <span
                              className={`font-bold mr-1 ${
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
                            <span>{line.text}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Comparativa de Tickets: Toast Real Cajera vs Kore IA */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                {/* Ticket Real Toast POS */}
                <div className="bg-white dark:bg-slate-950 rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                  <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-slate-100 dark:border-slate-800">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
                      <Receipt size={14} className="text-red-600" />
                      <span>{t('drive_thru.audios_toast_title')}</span>
                    </div>
                    {activePlayback.item.toastMatch && (
                      <span
                        className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold border ${
                          activePlayback.item.toastMatch.matchConfidence === 'exact'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                            : activePlayback.item.toastMatch.matchConfidence === 'probable'
                              ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                              : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                        }`}
                      >
                        {activePlayback.item.toastMatch.matchConfidence === 'exact'
                          ? t('drive_thru.audios_toast_match_exact')
                          : activePlayback.item.toastMatch.matchConfidence === 'probable'
                            ? t('drive_thru.audios_toast_match_probable')
                            : t('drive_thru.audios_toast_match_time')}
                      </span>
                    )}
                  </div>

                  {!activePlayback.toastTicket ? (
                    <p className="text-xs text-slate-500">{t('drive_thru.audios_toast_no_match')}</p>
                  ) : (
                    <div className="space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-500">
                        <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                          {t('drive_thru.audios_toast_check', { num: activePlayback.toastTicket.orderNumber || '—' })}
                        </span>
                        <span>
                          {formatPtShortTime(activePlayback.toastTicket.openedAt)} → {formatPtShortTime(activePlayback.toastTicket.closedAt)}
                        </span>
                      </div>
                      {activePlayback.toastTicket.cashierName && (
                        <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                          {t('drive_thru.audios_toast_cashier', { name: activePlayback.toastTicket.cashierName })}
                        </div>
                      )}
                      <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-48 overflow-y-auto pr-1">
                        {activePlayback.toastTicket.items.map((it, idx) => (
                          <div key={idx} className={`py-1 flex items-start justify-between gap-2 ${it.voided ? 'opacity-50 line-through' : ''}`}>
                            <div className="min-w-0">
                              <span className="font-bold text-slate-800 dark:text-slate-200">
                                {it.quantity}× {it.name}
                              </span>
                              {it.voided && (
                                <span className="ml-1 px-1 rounded bg-red-100 text-red-700 text-[9px] font-bold">
                                  {t('drive_thru.audios_toast_void')}
                                </span>
                              )}
                              {it.modifiers.length > 0 && (
                                <p className="text-[10px] text-slate-500 truncate">{it.modifiers.join(', ')}</p>
                              )}
                            </div>
                            <span className="font-mono font-semibold text-slate-700 dark:text-slate-200 shrink-0">
                              {formatDollarsUsd(it.priceDollars)}
                            </span>
                          </div>
                        ))}
                      </div>
                      <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-0.5 text-[11px]">
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span>{t('drive_thru.audios_toast_subtotal')}</span>
                          <span className="font-mono font-semibold">{formatDollarsUsd(activePlayback.toastTicket.netSalesDollars)}</span>
                        </div>
                        {activePlayback.toastTicket.discountsDollars > 0 && (
                          <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
                            <span>{t('drive_thru.audios_toast_discount')}</span>
                            <span className="font-mono">-{formatDollarsUsd(activePlayback.toastTicket.discountsDollars)}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-slate-500">
                          <span>{t('drive_thru.audios_toast_tax')}</span>
                          <span className="font-mono">{formatDollarsUsd(activePlayback.toastTicket.taxDollars)}</span>
                        </div>
                        <div className="flex justify-between text-sm font-bold text-slate-900 dark:text-white pt-1 border-t border-slate-100 dark:border-slate-800">
                          <span>{t('drive_thru.audios_toast_total')}</span>
                          <span className="font-mono">{formatDollarsUsd(activePlayback.toastTicket.totalDollars)}</span>
                        </div>
                        {toastVsKoreDiff && (
                          <div
                            className={`mt-1.5 px-2 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 ${
                              toastVsKoreDiff.isMatch
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                : 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
                            }`}
                          >
                            {toastVsKoreDiff.isMatch ? (
                              <>
                                <CheckCircle2 size={12} />
                                {t('drive_thru.audios_toast_vs_kore_match')}
                              </>
                            ) : (
                              <>
                                <AlertCircle size={12} />
                                {t('drive_thru.audios_toast_vs_kore_diff', {
                                  diff: `${toastVsKoreDiff.diff > 0 ? '+' : ''}${formatDollarsUsd(toastVsKoreDiff.diff)}`,
                                })}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Carrito Kore IA */}
                <div className="bg-white dark:bg-slate-950 rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                  <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-slate-100 dark:border-slate-800">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
                      <Bot size={14} className="text-red-600" />
                      <span>{t('drive_thru.audios_kore_cart_title')}</span>
                    </div>
                    {activePlayback.item.pairedKoreOutcome && outcomeBadge(activePlayback.item.pairedKoreOutcome)}
                  </div>

                  {activePlayback.koreLines.length === 0 ? (
                    <p className="text-xs text-slate-500">{t('drive_thru.audios_no_paired_kore')}</p>
                  ) : (
                    <div className="space-y-2 text-xs">
                      <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-48 overflow-y-auto pr-1">
                        {activePlayback.koreLines.map((l, idx) => (
                          <div key={idx} className="py-1 flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <span className="font-bold text-slate-800 dark:text-slate-200">
                                {l.quantity}× {l.name}
                              </span>
                              {l.modifiers.length > 0 && (
                                <p className="text-[10px] text-slate-500 truncate">{l.modifiers.join(', ')}</p>
                              )}
                              {l.notes && (
                                <p className="text-[10px] text-amber-700 dark:text-amber-400 truncate">{l.notes}</p>
                              )}
                            </div>
                            <span className="font-mono font-semibold text-slate-700 dark:text-slate-200 shrink-0">
                              {formatCentsUsd(l.lineTotalCents)}
                            </span>
                          </div>
                        ))}
                      </div>
                      <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-0.5 text-[11px]">
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span>{t('drive_thru.audios_toast_subtotal')}</span>
                          <span className="font-mono font-semibold">
                            {formatCentsUsd(
                              activePlayback.koreSubtotalCents !== null
                                ? activePlayback.koreSubtotalCents - activePlayback.koreDiscountCents
                                : null
                            )}
                          </span>
                        </div>
                        {activePlayback.koreDiscountCents > 0 && (
                          <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
                            <span>{t('drive_thru.audios_toast_discount')}</span>
                            <span className="font-mono">-{formatCentsUsd(activePlayback.koreDiscountCents)}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-slate-500">
                          <span>{t('drive_thru.audios_toast_tax')}</span>
                          <span className="font-mono">{formatCentsUsd(activePlayback.koreTaxCents)}</span>
                        </div>
                        <div className="flex justify-between text-sm font-bold text-slate-900 dark:text-white pt-1 border-t border-slate-100 dark:border-slate-800">
                          <span>{t('drive_thru.audios_toast_total')}</span>
                          <span className="font-mono">{formatCentsUsd(activePlayback.koreTotalCents)}</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
