/**
 * @module components/drive-thru/KoreNativeSimulatorPanel
 * @description Panel del Simulador Web conectado **100 % al motor real `TEG-KoreNative v1.6.22`** (`KoreOrderBrain`
 *   vía `/api/drive-thru/kore/native-sim` + voz verbatim `Kore 1.16×` vía `/api/drive-thru/kore/native-tts`).
 *   Permite probar exactamente lo mismo que corre en el Mini PC de `#6 LA Central`, con micrófono (Web Speech API)
 *   o texto directo, ticket en vivo (`KoreLiveTicket`), telemetría `FAST-PATH / LLM` y guardado real en
 *   `dt_kore_sim_sessions`.
 *
 * @businessRules
 * - Cero `gemini-4-live`: cada turno pasa por `KoreOrderBrain` real con las mismas 77+ reglas aprendidas y Fast-Paths.
 * - Cumple `ui-design-native-teg.md` (diseño claro nativo SM TEG + `dark:*`), `mandatory-surprise-loader.md`
 *   (`<SurpriseLoader size="sm" />` en carga de datos; `Loader2` compacto solo dentro de botones) y protocolo i18n ES/EN.
 * - Barge-in instantáneo: al enviar un nuevo turno o activar el micrófono, se detiene de inmediato el audio anterior.
 * - Guarda sesiones con `model: 'kore-native-v1.6.22'` y `order.engineVersion` real en `dt_kore_sim_sessions`.
 *
 * @dataFlow
 * - `POST /api/drive-thru/kore/native-sim` (`start` / `turn`) <-> `snapshot` en estado React <->
 *   `POST /api/drive-thru/kore/native-tts` (`audio/wav` `Kore 1.16×`) <-> `POST /api/drive-thru/kore/sessions`.
 */
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  Loader2,
  Mic,
  MicOff,
  Play,
  RotateCcw,
  Save,
  Send,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import KoreLiveTicket from './KoreLiveTicket'
import { useLanguage } from '@/lib/i18n'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import {
  createKoreOrderState,
  type KoreOrderState,
  type KoreOrderTotals,
} from '@/lib/drive-thru-kore-order'

interface SimStoreOption {
  id: number
  name: string
  externalId: string | null
}

interface NativeSimTurn {
  id: string
  role: 'customer' | 'kore' | 'system'
  text: string
  at: string
  usedFastPath?: boolean
  brainMs?: number
  toolsExecuted?: string[]
  lang?: 'es' | 'en'
}

interface BrowserSpeechRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null
  onerror: ((ev: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

interface KoreNativeSimulatorPanelProps {
  stores: SimStoreOption[]
  selectedStoreId: number
  onSelectStoreId: (id: number) => void
  onSessionSaved?: () => void
}

const EMPTY_TOTALS: KoreOrderTotals = {
  subtotalCents: 0,
  taxCents: 0,
  totalCents: 0,
  taxRatePct: 10.25,
  lineCount: 0,
  itemCount: 0,
}

export default function KoreNativeSimulatorPanel({
  stores,
  selectedStoreId,
  onSelectStoreId,
  onSessionSaved,
}: KoreNativeSimulatorPanelProps) {
  const { t, language } = useLanguage()
  const [phase, setPhase] = useState<'idle' | 'starting' | 'live' | 'confirmed'>('idle')
  const [engineVersion, setEngineVersion] = useState('1.6.22')
  const [simLang, setSimLang] = useState<'es' | 'en'>(language === 'en' ? 'en' : 'es')
  const [voiceEnabled, setVoiceEnabled] = useState(true)
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [isSending, setIsSending] = useState(false)
  const [isListening, setIsListening] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [inputText, setInputText] = useState('')
  const [interimText, setInterimText] = useState('')
  const [turns, setTurns] = useState<NativeSimTurn[]>([])
  const [order, setOrder] = useState<KoreOrderState>(() => createKoreOrderState())
  const [totals, setTotals] = useState<KoreOrderTotals>(EMPTY_TOTALS)
  const [storeMeta, setStoreMeta] = useState<{
    name: string
    customerName: string
    taxRatePct: number
    taxIsEstimate: boolean
    menuCount: number
  } | null>(null)
  const [startedAt, setStartedAt] = useState<string | null>(null)
  const [resetKey, setResetKey] = useState(0)

  const snapshotRef = useRef<unknown>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioUrlRef = useRef<string | null>(null)
  const ttsAbortRef = useRef<AbortController | null>(null)
  const recRef = useRef<BrowserSpeechRecognition | null>(null)
  const transcriptEndRef = useRef<HTMLDivElement | null>(null)
  const latenciesRef = useRef<number[]>([])
  const sendTurnRef = useRef<(text: string) => Promise<void>>(async () => {})

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [turns.length, interimText])

  const stopAudio = useCallback(() => {
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort()
      ttsAbortRef.current = null
    }
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
      audioRef.current = null
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current)
      audioUrlRef.current = null
    }
    setIsSpeaking(false)
  }, [])

  const stopMic = useCallback(() => {
    if (recRef.current) {
      try {
        recRef.current.stop()
      } catch {
        // Ignore already-stopped recognition
      }
      recRef.current = null
    }
    setIsListening(false)
    setInterimText('')
  }, [])

  useEffect(() => {
    return () => {
      stopAudio()
      stopMic()
    }
  }, [stopAudio, stopMic])

  const speakKore = useCallback(
    async (text: string, lang: 'es' | 'en') => {
      if (!voiceEnabled || !text.trim()) return
      stopAudio()
      const ctrl = new AbortController()
      ttsAbortRef.current = ctrl
      try {
        const res = await fetch('/api/drive-thru/kore/native-tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctrl.signal,
          body: JSON.stringify({
            text,
            lang,
            storeId: selectedStoreId,
            speechRate: 1.16,
          }),
        })
        if (!res.ok || ctrl.signal.aborted) return
        const blob = await res.blob()
        if (ctrl.signal.aborted) return
        const url = URL.createObjectURL(blob)
        audioUrlRef.current = url
        const audio = new Audio(url)
        audioRef.current = audio
        setIsSpeaking(true)
        audio.onended = () => {
          if (audioUrlRef.current === url) {
            URL.revokeObjectURL(url)
            audioUrlRef.current = null
          }
          setIsSpeaking(false)
        }
        audio.onerror = () => setIsSpeaking(false)
        await audio.play().catch(() => setIsSpeaking(false))
      } catch {
        setIsSpeaking(false)
      }
    },
    [selectedStoreId, stopAudio, voiceEnabled]
  )

  const handleStart = useCallback(async () => {
    stopAudio()
    stopMic()
    setErrorMessage(null)
    setSaveMessage(null)
    setPhase('starting')
    setTurns([])
    setOrder(createKoreOrderState())
    setTotals(EMPTY_TOTALS)
    snapshotRef.current = null
    latenciesRef.current = []
    setResetKey((k) => k + 1)

    try {
      const res = await fetch('/api/drive-thru/kore/native-sim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'start',
          storeId: selectedStoreId,
          lang: simLang,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || t('drive_thru.kore_native_sim_error_generic'))
      }
      snapshotRef.current = data.snapshot
      setEngineVersion(data.engineVersion || '1.6.22')
      setOrder(data.order)
      setTotals(data.totals)
      setStoreMeta(data.store)
      setStartedAt(data.startedAt || new Date().toISOString())
      setTurns([
        {
          id: `sys-start-${Date.now()}`,
          role: 'system',
          text: t('drive_thru.kore_native_sim_connected_badge', {
            version: data.engineVersion || '1.6.22',
            items: String(data.store?.menuCount ?? 0),
          }),
          at: new Date().toISOString(),
        },
        {
          id: `kore-greet-${Date.now()}`,
          role: 'kore',
          text: data.replyText,
          at: new Date().toISOString(),
          usedFastPath: true,
          brainMs: 0,
          lang: data.lang,
        },
      ])
      setPhase('live')
      void speakKore(data.replyText, data.lang === 'en' ? 'en' : 'es')
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : t('drive_thru.kore_native_sim_error_generic'))
      setPhase('idle')
    }
  }, [selectedStoreId, simLang, speakKore, stopAudio, stopMic, t])

  const sendTurn = useCallback(
    async (rawText: string) => {
      const clean = rawText.trim()
      if (!clean || isSending || (phase !== 'live' && phase !== 'confirmed')) return
      stopAudio()
      setErrorMessage(null)
      setSaveMessage(null)
      setInputText('')
      setIsSending(true)

      const nowIso = new Date().toISOString()
      setTurns((prev) => [
        ...prev,
        { id: `cust-${Date.now()}`, role: 'customer', text: clean, at: nowIso },
      ])

      try {
        const res = await fetch('/api/drive-thru/kore/native-sim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'turn',
            storeId: selectedStoreId,
            lang: simLang,
            text: clean,
            snapshot: snapshotRef.current,
          }),
        })
        const data = await res.json()
        if (!res.ok) {
          throw new Error(data.error || t('drive_thru.kore_native_sim_error_generic'))
        }
        snapshotRef.current = data.snapshot
        setEngineVersion(data.engineVersion || '1.6.22')
        setOrder(data.order)
        setTotals(data.totals)
        if (data.store) setStoreMeta(data.store)
        if (data.lang === 'en' || data.lang === 'es') setSimLang(data.lang)
        if (typeof data.brainMs === 'number' && Number.isFinite(data.brainMs)) {
          latenciesRef.current.push(Math.round(data.brainMs))
        }
        setTurns((prev) => [
          ...prev,
          {
            id: `kore-${Date.now()}`,
            role: 'kore',
            text: data.replyText || '',
            at: new Date().toISOString(),
            usedFastPath: Boolean(data.usedFastPath),
            brainMs: typeof data.brainMs === 'number' ? data.brainMs : undefined,
            toolsExecuted: Array.isArray(data.toolsExecuted) ? data.toolsExecuted : [],
            lang: data.lang,
          },
        ])
        if (data.shouldCloseSession && data.closeReason === 'order_confirmed') {
          setPhase('confirmed')
        } else if (phase === 'confirmed') {
          setPhase('live')
        }
        if (data.replyText) {
          void speakKore(data.replyText, data.lang === 'en' ? 'en' : 'es')
        }
      } catch (err: unknown) {
        setErrorMessage(err instanceof Error ? err.message : t('drive_thru.kore_native_sim_error_generic'))
      } finally {
        setIsSending(false)
      }
    },
    [isSending, phase, selectedStoreId, simLang, speakKore, stopAudio, t]
  )

  sendTurnRef.current = sendTurn

  const toggleMic = useCallback(() => {
    if (isListening) {
      stopMic()
      return
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => BrowserSpeechRecognition
      webkitSpeechRecognition?: new () => BrowserSpeechRecognition
    }
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition
    if (!Ctor) {
      setErrorMessage(t('drive_thru.kore_native_sim_mic_unsupported'))
      return
    }
    stopAudio()
    setErrorMessage(null)
    const rec = new Ctor()
    rec.lang = simLang === 'en' ? 'en-US' : 'es-US'
    rec.continuous = true
    rec.interimResults = true
    rec.maxAlternatives = 1
    rec.onresult = (ev) => {
      let interim = ''
      let finalChunk = ''
      for (let i = 0; i < ev.results.length; i++) {
        const res = ev.results[i]
        const txt = res[0]?.transcript || ''
        if (res.isFinal) finalChunk += `${txt} `
        else interim += txt
      }
      setInterimText(interim.trim())
      const trimmedFinal = finalChunk.trim()
      if (trimmedFinal) {
        stopMic()
        void sendTurnRef.current(trimmedFinal)
      }
    }
    rec.onerror = (ev) => {
      if (ev.error && ev.error !== 'no-speech' && ev.error !== 'aborted') {
        setErrorMessage(t('drive_thru.kore_native_sim_mic_error', { code: ev.error }))
      }
      stopMic()
    }
    rec.onend = () => {
      recRef.current = null
      setIsListening(false)
      setInterimText('')
    }
    recRef.current = rec
    try {
      rec.start()
      setIsListening(true)
    } catch {
      stopMic()
    }
  }, [isListening, simLang, stopAudio, stopMic, t])

  const handleSaveSession = useCallback(async () => {
    if (isSaving || turns.length === 0) return
    setIsSaving(true)
    setErrorMessage(null)
    setSaveMessage(null)
    try {
      const outcome = order.status === 'confirmed' ? 'confirmed' : order.status === 'cancelled' ? 'cancelled' : 'abandoned'
      const lats = latenciesRef.current
      const avgLatencyMs = lats.length > 0 ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) : undefined
      const sortedLats = [...lats].sort((a, b) => a - b)
      const p95LatencyMs =
        sortedLats.length > 0 ? sortedLats[Math.min(sortedLats.length - 1, Math.floor(sortedLats.length * 0.95))] : undefined
      const res = await fetch('/api/drive-thru/kore/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: selectedStoreId,
          startedAt: startedAt || new Date().toISOString(),
          endedAt: new Date().toISOString(),
          lang: simLang,
          outcome,
          model: `kore-native-v${engineVersion}`,
          avgLatencyMs,
          p95LatencyMs,
          order: { ...order, nativeEngine: true, engineVersion },
          transcript: turns.map((turn) => ({
            role: turn.role,
            text: turn.text,
            at: turn.at,
          })),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || t('drive_thru.kore_native_sim_save_error'))
      setSaveMessage(t('drive_thru.kore_native_sim_save_ok'))
      onSessionSaved?.()
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : t('drive_thru.kore_native_sim_save_error'))
    } finally {
      setIsSaving(false)
    }
  }, [engineVersion, isSaving, onSessionSaved, order, selectedStoreId, simLang, startedAt, t, turns])

  const activeStore = stores.find((s) => s.id === selectedStoreId)
  const customerDisplayName =
    storeMeta?.customerName ||
    formatCustomerStoreName(activeStore?.name || `Store #${selectedStoreId}`, simLang)

  return (
    <div className="space-y-3">
      {/* Barra de control nativa SM TEG */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
              <CheckCircle2 size={13} />
              {t('drive_thru.kore_native_sim_badge', { version: engineVersion })}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {t('drive_thru.kore_native_sim_subtitle')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setVoiceEnabled((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              {voiceEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              {voiceEnabled ? t('drive_thru.kore_native_sim_voice_on') : t('drive_thru.kore_native_sim_voice_off')}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedStoreId}
            onChange={(e) => {
              onSelectStoreId(Number(e.target.value))
              if (phase !== 'idle') {
                stopAudio()
                stopMic()
                setPhase('idle')
              }
            }}
            className="px-3 py-2 rounded-lg text-xs font-semibold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
          >
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                #{s.id} {s.name}
              </option>
            ))}
          </select>

          <select
            value={simLang}
            onChange={(e) => setSimLang(e.target.value === 'en' ? 'en' : 'es')}
            className="px-3 py-2 rounded-lg text-xs font-semibold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
          >
            <option value="es">Español</option>
            <option value="en">English</option>
          </select>

          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={phase === 'starting'}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-700 text-white disabled:opacity-60 cursor-pointer"
          >
            {phase === 'starting' ? (
              <Loader2 size={14} className="animate-spin" />
            ) : phase === 'idle' ? (
              <Play size={14} />
            ) : (
              <RotateCcw size={14} />
            )}
            {phase === 'idle' ? t('drive_thru.kore_native_sim_start') : t('drive_thru.kore_native_sim_restart')}
          </button>

          {turns.length > 0 && (
            <button
              type="button"
              onClick={() => void handleSaveSession()}
              disabled={isSaving}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
            >
              {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              {t('drive_thru.kore_native_sim_save')}
            </button>
          )}
        </div>

        {errorMessage && (
          <p className="text-xs font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-lg px-3 py-2">
            {errorMessage}
          </p>
        )}
        {saveMessage && (
          <p className="text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg px-3 py-2">
            {saveMessage}
          </p>
        )}
      </div>

      {/* Ticket en vivo + Conversación real KoreNative */}
      <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
        <div className="md:col-span-3">
          <KoreLiveTicket
            order={order}
            totals={totals}
            taxRatePct={storeMeta?.taxRatePct ?? null}
            taxIsEstimate={storeMeta?.taxIsEstimate ?? true}
            customerStoreName={customerDisplayName}
            active={phase === 'live'}
            resetKey={resetKey}
          />
        </div>

        <div className="md:col-span-2 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 flex flex-col min-h-[460px] max-h-[640px]">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h3 className="text-sm font-black text-slate-900 dark:text-white">{t('drive_thru.kore_transcript')}</h3>
            {isSpeaking && <Volume2 size={16} className="text-emerald-600 animate-pulse" />}
          </div>

          <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2">
            {phase === 'starting' && (
              <SurpriseLoader size="sm" message={t('drive_thru.kore_native_sim_loading')} />
            )}
            {phase === 'idle' && turns.length === 0 && (
              <p className="text-sm text-slate-400 text-center py-10 px-4">
                {t('drive_thru.kore_native_sim_empty')}
              </p>
            )}
            {turns.map((turn) => {
              if (turn.role === 'system') {
                return (
                  <div
                    key={turn.id}
                    className="text-[11px] font-semibold text-center px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                  >
                    {turn.text}
                  </div>
                )
              }
              const isCustomer = turn.role === 'customer'
              return (
                <div key={turn.id} className={`flex flex-col ${isCustomer ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`max-w-[90%] rounded-xl px-3 py-2 text-xs leading-relaxed ${
                      isCustomer
                        ? 'bg-red-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {turn.text}
                  </div>
                  {!isCustomer && (
                    <div className="flex items-center gap-1.5 mt-1 flex-wrap px-1">
                      {typeof turn.brainMs === 'number' && (
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded ${
                            turn.usedFastPath
                              ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                              : 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300'
                          }`}
                        >
                          {turn.usedFastPath && <Zap size={10} />}
                          {turn.usedFastPath ? 'FAST-PATH' : 'LLM'} · {turn.brainMs} ms
                        </span>
                      )}
                      {turn.toolsExecuted && turn.toolsExecuted.length > 0 && (
                        <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                          {turn.toolsExecuted.join(', ')}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
            {interimText && (
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-xl px-3 py-1.5 text-xs italic bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800">
                  {interimText}...
                </div>
              </div>
            )}
            <div ref={transcriptEndRef} />
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault()
              void sendTurn(inputText)
            }}
            className="p-3 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2"
          >
            <button
              type="button"
              onClick={toggleMic}
              disabled={phase === 'idle' || phase === 'starting'}
              title={isListening ? t('drive_thru.kore_native_sim_mic_stop') : t('drive_thru.kore_native_sim_mic_start')}
              className={`p-2 rounded-lg border shrink-0 cursor-pointer disabled:opacity-50 ${
                isListening
                  ? 'bg-red-600 border-red-600 text-white animate-pulse'
                  : 'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {isListening ? <MicOff size={16} /> : <Mic size={16} />}
            </button>
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              disabled={phase === 'idle' || phase === 'starting' || isSending}
              placeholder={t('drive_thru.kore_native_sim_input_placeholder')}
              className="flex-1 px-3 py-2 rounded-lg text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={phase === 'idle' || phase === 'starting' || isSending || !inputText.trim()}
              className="inline-flex items-center justify-center p-2 rounded-lg bg-red-600 hover:bg-red-700 text-white shrink-0 disabled:opacity-50 cursor-pointer"
            >
              {isSending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}
