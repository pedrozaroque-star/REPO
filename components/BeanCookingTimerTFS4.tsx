'use client'

/**
 * @module components/BeanCookingTimerTFS4
 * @description Panel de **3 Cronómetros Dedicados** integrado en la Tableta 2 de Cocina Trasera / Bodega
 *   (`/inventory/preparador/bodega`) para Tacos Gavilan (orden físico en cocina):
 *   1. `T1` — **Frijoles de la Olla** (`FRIJOLES_OLLA`)
 *   2. `T2` — **Frijoles Molidos** (`FRIJOLES_MOLIDOS`)
 *   3. `T3` — **Champurrado** (`CHAMPURRADO`)
 *   Soporta acabado industrial dual idéntico a la Tableta Preparador frontal: **Día ("Warm Ceramic")** por defecto
 *   y **Noche ("Comal Graphite")** vía prop `isDark`.
 *
 * @businessRules
 * - Muestra únicamente 3 cronómetros directos 1-a-1 (uno por producto) con inicio a 1 toque para guantes húmedos,
 *   sin botones manuales `+ H / M / S -` en cocina.
 * - En Modo Tableta (`isFullscreen === true`) los tiempos permanecen bloqueados; en la PC del Manager (`!isFullscreen`,
 *   roles `manager`, `general_manager`, `gerente`, `asistente`, `supervisor`, `admin`) aparece el botón `Editar Tiempos`
 *   (además del acceso directo desde `/order-ready-board` y `/inventory/preparador`), propagando cambios en `< 1s`
 *   vía Supabase Realtime (`bean_timer_store_presets`).
 * - Los 3 cronómetros (`#1`, `#2`, `#3`) JAMÁS se ocultan ni se desmontan (permanecen 100% fijos y visibles
 *   a la derecha en todo momento, incluso durante alertas de línea), y su ciclo de audio (`/sounds/alarm.mp3`
 *   amplificado `3.4x` + voz neuronal femenina oficial `Kore`) es 100% independiente de las alertas de insumos.
 * - El canal `#3` (`T3` — `CHAMPURRADO`) se sincroniza bidireccionalmente `1:1` con `ChampurradoMasterPanel`
 *   (inicio externo a 1 toque, recordatorio limpio de Bolsas + Agua sin decimales, y acreditación automática al apagar).
 * - Registra cada tanda en `bean_cooking_logs` con sus segundos exactos de sobrecocción (`overtime_seconds`).
 *
 * @dataFlow
 * - `localStorage` (`teg_bean_timer_active_${storeId}`) + `/api/preparador/bean-timer` + Realtime
 *   (`bean_cooking_logs`, `bean_timer_presets`, `bean_timer_store_presets`).
 *
 * @notes
 * - FIX (2026-12-29, P1.5a–e):
 *   1) Migra `bindGloveTap` al motor unificado `useKitchenTapGuard` (`lib/kitchen-touch.ts`) con paridad mouse/táctil.
 *   2) Agrega bloqueo `1500ms` post-`START` y separa físicamente `Cancelar` (zona izquierda inferior) del botón `INICIAR`/`APAGAR`
 *      derecho + espera `400ms` entre `Cancelar` y `Confirmar ✕` para erradicar cancelaciones accidentales con guantes húmedos.
 *   3) Selector táctil `1B | 2B | 3B` en la tarjeta `T3 CHAMPURRADO IDLE` (tiempos por tienda, cero decimales, cero `%`).
 *   4) Serializa `POST START` en vuelo antes de enviar `POST CANCEL`/`COMPLETE`, bloquea resurrección por Realtime durante el cierre,
 *      muestra avisos de error reales si falla red/servidor y consume `externalChampurradoStartRequest` una sola vez vía callback.
 * - UPGRADE (2026-12-29, Alarma Sonora/Visual de Poner Champurrado):
 *   Reporta `onBeanAlarmActiveChange` para evitar colisión de sirenas, ilumina `T3` (`IDLE`) con anillo GPU pulsante y
 *   botón `INICIAR` rojo/ámbar de alto contraste, y muestra `alarmCrownStartBoil` en la corona superior cuando no hay alarma de olla lista.
 */

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  Lock,
  History,
  Settings2,
  X,
  CheckCircle2,
  Clock,
  Flame,
  Maximize2,
  Minimize2,
  Play,
  Coffee,
} from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import { useLanguage } from '@/lib/i18n'
import { createClient } from '@/lib/supabase-client'
import { ensureFreshTabletAuth, getTabletNoCacheHeaders, safeLocalStorageSet } from '@/lib/tablet-cache-cleaner'
import { pickStrictFemaleBrowserVoice } from '@/lib/phone-speech-format'
import { useKitchenTapGuard } from '@/lib/kitchen-touch'
import KitchenTimersSettingsModal from '@/components/KitchenTimersSettingsModal'
import {
  BEAN_PRODUCT_KEYS,
  BEAN_TIMER_ALARM_BOOST_GAIN,
  BEAN_TIMER_ALARM_DUCKED_GAIN,
  BEAN_TIMER_ALARM_SOUND_URL,
  BEAN_TIMER_CHANNELS,
  BEAN_TIMER_KORE_VOICE_BOOST_GAIN,
  BEAN_TIMER_OFFICIAL_VOICE,
  BeanHistoryProductKey,
  BeanTimerChannelId,
  BeanProductKey,
  BeanTimerPresetMap,
  BeanChannelsStateMap,
  BeanCookingHistoryEntry,
  COOPER_TFS4_CHANNEL_SPECS,
  DEFAULT_BEAN_TIMER_PRESETS,
  MAX_ACTIVE_BEAN_TIMER_AGE_MS,
  createEmptyBeanChannelsMap,
  evaluateChannelLiveSnapshot,
  formatOvertimeLabel,
  formatPresetDurationCompact,
  getAlarmingChannelsOrdered,
  getBeanTimerKorePhrase,
  getBeanTimerStaticKoreWavUrl,
  getChampurradoPresetSecondsForBags,
  getChannelForProduct,
  getProductForChannel,
  isValidBeanChannelId,
  isValidBeanProductKey,
  resolveBeanBusinessContext,
  sanitizeBeanPresetMap,
} from '@/lib/bean-timer'
import type {
  ChampurradoBagBatchOption,
  ChampurradoT3SnapshotInput,
} from '@/lib/champurrado-control'

const MANAGER_EDIT_ROLES = new Set([
  'admin',
  'supervisor',
  'manager',
  'general_manager',
  'gerente',
  'asistente',
  'assistant',
])

export interface BeanCookingTimerTFS4Props {
  storeId: string
  storeLabel?: string
  isMuted: boolean
  isDark?: boolean
  userRole?: string
  isFullscreen?: boolean
  compactDuringAlert?: boolean
  isTimerMaximized?: boolean
  onToggleMaximize?: () => void
  champurradoActiveBags?: ChampurradoBagBatchOption
  externalChampurradoStartRequest?: { seq: number; bags: ChampurradoBagBatchOption } | null
  onExternalChampurradoStartConsumed?: (seq: number) => void
  onChampurradoActiveBagsChange?: (bags: ChampurradoBagBatchOption) => void
  externalPresetsOverride?: BeanTimerPresetMap | null
  onPresetsChange?: (presets: BeanTimerPresetMap) => void
  onOpenChampurradoTimes?: () => void
  onChampurradoSnapshotChange?: (snap: ChampurradoT3SnapshotInput) => void
  onChampurradoDirectStart?: (targetSec: number, bags: ChampurradoBagBatchOption) => void
  onChampurradoCancel?: () => void
  onChampurradoComplete?: () => void
  champurradoBoilAlert?: {
    active: boolean
    urgent: boolean
    expired6h: boolean
    bags: ChampurradoBagBatchOption
    snoozed: boolean
  } | null
  onBeanAlarmActiveChange?: (active: boolean) => void
  onFocusChampurradoTab?: () => void
}

export default function BeanCookingTimerTFS4({
  storeId,
  storeLabel,
  isMuted,
  isDark = false,
  userRole,
  isFullscreen = false,
  compactDuringAlert: _compactDuringAlert = false,
  isTimerMaximized = false,
  onToggleMaximize,
  champurradoActiveBags = 1,
  externalChampurradoStartRequest = null,
  onExternalChampurradoStartConsumed,
  onChampurradoActiveBagsChange,
  externalPresetsOverride = null,
  onPresetsChange,
  onOpenChampurradoTimes,
  onChampurradoSnapshotChange,
  onChampurradoDirectStart,
  onChampurradoCancel,
  onChampurradoComplete,
  champurradoBoilAlert = null,
  onBeanAlarmActiveChange,
  onFocusChampurradoTab,
}: BeanCookingTimerTFS4Props) {
  const { t, language } = useLanguage()
  const { bindInstantTap } = useKitchenTapGuard()
  const supabase = useMemo(() => createClient(), [])

  const roleLower = (userRole || '').trim().toLowerCase()
  const canEditOnPc = !isFullscreen && MANAGER_EDIT_ROLES.has(roleLower)

  const [presets, setPresets] = useState<BeanTimerPresetMap>({
    ...DEFAULT_BEAN_TIMER_PRESETS,
  })
  const [channels, setChannels] = useState<BeanChannelsStateMap>(() => createEmptyBeanChannelsMap())
  const [todayHistory, setTodayHistory] = useState<BeanCookingHistoryEntry[]>([])
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  // Protección de 2 toques + bloqueo 1.5s post-START + espera 400ms arm->confirmar para cancelar sin accidentes con guante
  const [confirmCancelChannel, setConfirmCancelChannel] = useState<BeanTimerChannelId | null>(null)
  const cancelResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelArmedAtMsRef = useRef<number>(0)
  const lastStartedAtMsByChannelRef = useRef<Record<BeanTimerChannelId, number>>({
    T1: 0,
    T2: 0,
    T3: 0,
  })
  const channelOpGenRef = useRef<Record<BeanTimerChannelId, number>>({
    T1: 0,
    T2: 0,
    T3: 0,
  })
  const pendingStartPromiseRef = useRef<
    Record<BeanTimerChannelId, Promise<{ ok: boolean; logId: string | null }> | null>
  >({
    T1: null,
    T2: null,
    T3: null,
  })
  const recentlyClosedUntilRef = useRef<Record<BeanTimerChannelId, number>>({
    T1: 0,
    T2: 0,
    T3: 0,
  })
  const [t3LocalSelectedBags, setT3LocalSelectedBags] = useState<ChampurradoBagBatchOption>(
    () => (champurradoActiveBags === 3 ? 3 : champurradoActiveBags === 2 ? 2 : 1)
  )
  const t3ActiveBagsRef = useRef<ChampurradoBagBatchOption>(
    champurradoActiveBags === 3 ? 3 : champurradoActiveBags === 2 ? 2 : 1
  )

  useEffect(() => {
    const safeProp: ChampurradoBagBatchOption =
      champurradoActiveBags === 3 ? 3 : champurradoActiveBags === 2 ? 2 : 1
    setT3LocalSelectedBags(safeProp)
    t3ActiveBagsRef.current = safeProp
  }, [champurradoActiveBags])

  // Modales y avisos
  const [savedBanner, setSavedBanner] = useState<boolean>(false)
  const [timerErrorToast, setTimerErrorToast] = useState<string | null>(null)
  const timerErrorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [showHistoryModal, setShowHistoryModal] = useState<boolean>(false)
  const [showSettingsModal, setShowSettingsModal] = useState<boolean>(false)

  const showTimerError = useCallback((msg: string) => {
    if (timerErrorTimeoutRef.current) clearTimeout(timerErrorTimeoutRef.current)
    setTimerErrorToast(msg)
    timerErrorTimeoutRef.current = setTimeout(() => {
      setTimerErrorToast(null)
    }, 6000)
  }, [])

  // Motor de Audio de Alta Potencia en Cocina (`/sounds/alarm.mp3` amplificado + Voz Neuronal Oficial `Kore`)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const alarmGainNodeRef = useRef<GainNode | null>(null)
  const voiceGainNodeRef = useRef<GainNode | null>(null)
  const alarmRawBytesRef = useRef<ArrayBuffer | null>(null)
  const alarmBufferRef = useRef<AudioBuffer | null>(null)
  const activeAlarmSourceRef = useRef<AudioBufferSourceNode | null>(null)
  const activeVoiceSourceRef = useRef<AudioBufferSourceNode | null>(null)
  const activeFallbackVoiceAudioRef = useRef<HTMLAudioElement | null>(null)
  const koreBufferCacheRef = useRef<Map<string, AudioBuffer>>(new Map())
  const koreBlobUrlCacheRef = useRef<Map<string, string>>(new Map())
  const koreInflightFetchRef = useRef<Map<string, Promise<ArrayBuffer | null>>>(new Map())
  const backupAudioRef = useRef<HTMLAudioElement | null>(null)
  const alarmSessionGenRef = useRef<number>(0)
  const isVoiceSpeakingRef = useRef<boolean>(false)
  const calloutRotationRef = useRef<number>(0)
  const announcedSessionKeysRef = useRef<Set<string>>(new Set())
  const alarmNotifiedDbSetRef = useRef<Set<string>>(new Set())

  const getProductLabel = useCallback(
    (key: BeanHistoryProductKey) => {
      if (key === 'FRIJOLES_MOLIDOS') return t('prep.beanTimer.frijolesMolidos')
      if (key === 'FRIJOLES_OLLA') return t('prep.beanTimer.frijolesOlla')
      if (key === 'CHAMPURRADO') return t('prep.beanTimer.champurrado')
      return t('prep.beanTimer.frijolesEnteros')
    },
    [t]
  )

  const fetchBeanTimerAuth = useCallback(
    async (url: string, init: RequestInit = {}): Promise<Response> => {
      const doReq = () =>
        fetch(url, {
          ...init,
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
          headers: {
            ...(init.headers || {}),
            ...getTabletNoCacheHeaders(),
          },
        })
      let res = await doReq()
      if (res.status === 401) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
        if (refreshed) {
          res = await doReq()
        }
      }
      return res
    },
    []
  )

  const ensureAudioContextUnlocked = useCallback(() => {
    if (typeof window === 'undefined') return null
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
      if (!AudioCtx) return null

      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        const ctx: AudioContext = new AudioCtx()
        const alarmGain = ctx.createGain()
        const voiceGain = ctx.createGain()
        const highpass = ctx.createBiquadFilter()
        const presence = ctx.createBiquadFilter()
        const limiter = ctx.createDynamicsCompressor()

        alarmGain.gain.setValueAtTime(BEAN_TIMER_ALARM_BOOST_GAIN, ctx.currentTime)
        voiceGain.gain.setValueAtTime(BEAN_TIMER_KORE_VOICE_BOOST_GAIN, ctx.currentTime)

        highpass.type = 'highpass'
        highpass.frequency.setValueAtTime(110, ctx.currentTime)
        highpass.Q.setValueAtTime(0.707, ctx.currentTime)

        presence.type = 'peaking'
        presence.frequency.setValueAtTime(2500, ctx.currentTime)
        presence.Q.setValueAtTime(1.0, ctx.currentTime)
        presence.gain.setValueAtTime(4.0, ctx.currentTime)

        limiter.threshold.setValueAtTime(-2.0, ctx.currentTime)
        limiter.knee.setValueAtTime(4.0, ctx.currentTime)
        limiter.ratio.setValueAtTime(20.0, ctx.currentTime)
        limiter.attack.setValueAtTime(0.001, ctx.currentTime)
        limiter.release.setValueAtTime(0.09, ctx.currentTime)

        alarmGain.connect(highpass)
        voiceGain.connect(highpass)
        highpass.connect(presence)
        presence.connect(limiter)
        limiter.connect(ctx.destination)

        audioCtxRef.current = ctx
        alarmGainNodeRef.current = alarmGain
        voiceGainNodeRef.current = voiceGain
      }

      if (audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {})
      }
      return audioCtxRef.current
    } catch {
      return null
    }
  }, [])

  const preloadAlarmAudioBuffer = useCallback(async (): Promise<AudioBuffer | null> => {
    if (alarmBufferRef.current) return alarmBufferRef.current
    if (typeof window === 'undefined') return null
    try {
      if (!alarmRawBytesRef.current) {
        const res = await fetch(BEAN_TIMER_ALARM_SOUND_URL, { cache: 'force-cache' })
        if (!res.ok) return null
        const buf = await res.arrayBuffer()
        if (buf.byteLength < 1000) return null
        alarmRawBytesRef.current = buf
      }
      const ctx = ensureAudioContextUnlocked()
      if (!ctx) return null
      const decoded = await ctx.decodeAudioData(alarmRawBytesRef.current.slice(0))
      alarmBufferRef.current = decoded
      return decoded
    } catch {
      return null
    }
  }, [ensureAudioContextUnlocked])

  const loadKoreVoiceClip = useCallback(
    async (
      productKey: BeanProductKey,
      targetLang: 'es' | 'en'
    ): Promise<{ audioBuffer: AudioBuffer | null; blobUrl: string | null }> => {
      if (typeof window === 'undefined') return { audioBuffer: null, blobUrl: null }
      const cacheKey = `${productKey}:${targetLang}`
      const existingBuf = koreBufferCacheRef.current.get(cacheKey) || null
      const existingBlob = koreBlobUrlCacheRef.current.get(cacheKey) || null
      if (existingBuf && existingBlob) {
        return { audioBuffer: existingBuf, blobUrl: existingBlob }
      }

      let rawFetchJob = koreInflightFetchRef.current.get(cacheKey)
      if (!rawFetchJob) {
        rawFetchJob = (async (): Promise<ArrayBuffer | null> => {
          const staticUrl = getBeanTimerStaticKoreWavUrl(productKey, targetLang)
          if (staticUrl) {
            try {
              const staticRes = await fetch(staticUrl, { cache: 'no-cache' })
              if (staticRes.ok) {
                const bytes = await staticRes.arrayBuffer()
                if (bytes.byteLength > 1000) return bytes
              }
            } catch {}
          }

          // Síntesis/caché permanente en Supabase Storage con voz oficial Kore (autenticada)
          try {
            const phrase = getBeanTimerKorePhrase(productKey, targetLang)
            const apiUrl = `/api/order-ready/announcement-tts?text=${encodeURIComponent(phrase)}&lang=${targetLang}&voice=${BEAN_TIMER_OFFICIAL_VOICE}`
            const apiRes = await fetchBeanTimerAuth(apiUrl)
            if (apiRes.ok) {
              const bytes = await apiRes.arrayBuffer()
              if (bytes.byteLength > 1000) return bytes
            }
          } catch {}

          return null
        })()
        koreInflightFetchRef.current.set(cacheKey, rawFetchJob)
      }

      const rawBytes = await rawFetchJob.finally(() => {
        koreInflightFetchRef.current.delete(cacheKey)
      })
      if (!rawBytes) return { audioBuffer: existingBuf, blobUrl: existingBlob }

      let blobUrl = existingBlob
      if (!blobUrl) {
        blobUrl = URL.createObjectURL(new Blob([rawBytes], { type: 'audio/wav' }))
        koreBlobUrlCacheRef.current.set(cacheKey, blobUrl)
      }

      let audioBuffer = existingBuf
      if (!audioBuffer) {
        try {
          const ctx = ensureAudioContextUnlocked()
          if (ctx) {
            audioBuffer = await ctx.decodeAudioData(rawBytes.slice(0))
            koreBufferCacheRef.current.set(cacheKey, audioBuffer)
          }
        } catch {}
      }

      return { audioBuffer, blobUrl }
    },
    [ensureAudioContextUnlocked, fetchBeanTimerAuth]
  )

  useEffect(() => {
    const activeLang: 'es' | 'en' = language === 'en' ? 'en' : 'es'
    let listenersAttached = true

    const detachListeners = () => {
      if (!listenersAttached) return
      listenersAttached = false
      window.removeEventListener('pointerdown', warmAudioAssets)
      window.removeEventListener('touchstart', warmAudioAssets)
      window.removeEventListener('click', warmAudioAssets)
      window.removeEventListener('keydown', warmAudioAssets)
    }

    const warmAudioAssets = () => {
      const ctx = ensureAudioContextUnlocked()
      void preloadAlarmAudioBuffer()
      for (const prod of BEAN_PRODUCT_KEYS) {
        void loadKoreVoiceClip(prod, activeLang)
      }
      const allKoreCached = BEAN_PRODUCT_KEYS.every((prod) =>
        koreBufferCacheRef.current.has(`${prod}:${activeLang}`)
      )
      if (ctx?.state === 'running' && alarmBufferRef.current && allKoreCached) {
        detachListeners()
      }
    }

    warmAudioAssets()
    if (listenersAttached) {
      window.addEventListener('pointerdown', warmAudioAssets, { passive: true })
      window.addEventListener('touchstart', warmAudioAssets, { passive: true })
      window.addEventListener('click', warmAudioAssets, { passive: true })
      window.addEventListener('keydown', warmAudioAssets, { passive: true })
    }
    return () => {
      detachListeners()
    }
  }, [ensureAudioContextUnlocked, language, loadKoreVoiceClip, preloadAlarmAudioBuffer])

  const setAlarmDuckingState = useCallback((ducked: boolean) => {
    const targetGain = ducked ? BEAN_TIMER_ALARM_DUCKED_GAIN : BEAN_TIMER_ALARM_BOOST_GAIN
    const ctx = audioCtxRef.current
    const gainNode = alarmGainNodeRef.current
    if (ctx && gainNode) {
      try {
        gainNode.gain.cancelScheduledValues(ctx.currentTime)
        gainNode.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.04)
      } catch {
        gainNode.gain.value = targetGain
      }
    }
    if (backupAudioRef.current) {
      backupAudioRef.current.volume = ducked ? 0.18 : 1.0
    }
  }, [])

  const stopAllBeanAlarmAudio = useCallback(() => {
    alarmSessionGenRef.current += 1
    isVoiceSpeakingRef.current = false

    if (activeAlarmSourceRef.current) {
      try {
        activeAlarmSourceRef.current.onended = null
        activeAlarmSourceRef.current.stop()
        activeAlarmSourceRef.current.disconnect()
      } catch {}
      activeAlarmSourceRef.current = null
    }

    if (backupAudioRef.current) {
      try {
        backupAudioRef.current.pause()
        backupAudioRef.current.currentTime = 0
        backupAudioRef.current.volume = 1.0
      } catch {}
    }

    if (activeVoiceSourceRef.current) {
      try {
        activeVoiceSourceRef.current.onended = null
        activeVoiceSourceRef.current.stop()
        activeVoiceSourceRef.current.disconnect()
      } catch {}
      activeVoiceSourceRef.current = null
    }

    if (activeFallbackVoiceAudioRef.current) {
      try {
        activeFallbackVoiceAudioRef.current.onended = null
        activeFallbackVoiceAudioRef.current.onerror = null
        activeFallbackVoiceAudioRef.current.pause()
        activeFallbackVoiceAudioRef.current.removeAttribute('src')
      } catch {}
      activeFallbackVoiceAudioRef.current = null
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel()
      } catch {}
    }
  }, [])

  useEffect(() => {
    const blobCache = koreBlobUrlCacheRef.current
    return () => {
      stopAllBeanAlarmAudio()
      blobCache.forEach((url) => {
        try {
          URL.revokeObjectURL(url)
        } catch {}
      })
      blobCache.clear()
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => {})
      }
    }
  }, [stopAllBeanAlarmAudio])

  const playTactileBeep = useCallback(
    (freq = 1046, durationMs = 75) => {
      if (isMuted) return
      const ctx = ensureAudioContextUnlocked()
      if (!ctx) return
      try {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'triangle'
        osc.frequency.setValueAtTime(freq, ctx.currentTime)
        gain.gain.setValueAtTime(0.32, ctx.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durationMs / 1000)
        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start()
        osc.stop(ctx.currentTime + durationMs / 1000 + 0.01)
      } catch {}
    },
    [ensureAudioContextUnlocked, isMuted]
  )

  const startContinuousLoudAlarmLoop = useCallback(
    async (expectedGen: number) => {
      if (isMuted || alarmSessionGenRef.current !== expectedGen) return
      if (activeAlarmSourceRef.current) return

      const ctx = ensureAudioContextUnlocked()
      let buffer = alarmBufferRef.current

      if (ctx) {
        if (ctx.state === 'suspended') {
          await Promise.race([
            ctx.resume().catch(() => {}),
            new Promise((r) => setTimeout(r, 350)),
          ])
        }
        if (!buffer) {
          buffer = await preloadAlarmAudioBuffer()
        }
      }

      if (alarmSessionGenRef.current !== expectedGen || isMuted) return

      if (ctx && ctx.state === 'running' && buffer && alarmGainNodeRef.current) {
        try {
          if (backupAudioRef.current && !backupAudioRef.current.paused) {
            backupAudioRef.current.pause()
            backupAudioRef.current.currentTime = 0
          }
          setAlarmDuckingState(isVoiceSpeakingRef.current)
          const src = ctx.createBufferSource()
          src.buffer = buffer
          src.loop = true
          src.connect(alarmGainNodeRef.current)
          src.start(0)
          activeAlarmSourceRef.current = src
          return
        } catch {}
      }

      if (backupAudioRef.current) {
        backupAudioRef.current.loop = true
        backupAudioRef.current.volume = isVoiceSpeakingRef.current ? 0.18 : 1.0
        backupAudioRef.current.play().catch(() => {})
      }
    },
    [ensureAudioContextUnlocked, isMuted, preloadAlarmAudioBuffer, setAlarmDuckingState]
  )

  const playKoreKitchenCallout = useCallback(
    async (productKey: BeanProductKey, expectedGen: number) => {
      if (isMuted || isVoiceSpeakingRef.current || alarmSessionGenRef.current !== expectedGen) {
        return
      }

      const activeLang: 'es' | 'en' = language === 'en' ? 'en' : 'es'
      isVoiceSpeakingRef.current = true
      setAlarmDuckingState(true)

      const finishSpeech = () => {
        isVoiceSpeakingRef.current = false
        if (alarmSessionGenRef.current === expectedGen && !isMuted) {
          setAlarmDuckingState(false)
          if (!activeAlarmSourceRef.current) {
            void startContinuousLoudAlarmLoop(expectedGen)
          }
        }
      }

      try {
        const { audioBuffer, blobUrl } = await loadKoreVoiceClip(productKey, activeLang)
        if (alarmSessionGenRef.current !== expectedGen || isMuted) {
          finishSpeech()
          return
        }

        const ctx = ensureAudioContextUnlocked()
        if (ctx && ctx.state === 'suspended') {
          await Promise.race([
            ctx.resume().catch(() => {}),
            new Promise((r) => setTimeout(r, 350)),
          ])
        }

        if (ctx && ctx.state === 'running' && audioBuffer && voiceGainNodeRef.current) {
          await new Promise<void>((resolve) => {
            let settled = false
            const done = () => {
              if (!settled) {
                settled = true
                clearTimeout(watchdog)
                if (activeVoiceSourceRef.current === source) {
                  activeVoiceSourceRef.current = null
                }
                resolve()
              }
            }
            const source = ctx.createBufferSource()
            source.buffer = audioBuffer
            source.connect(voiceGainNodeRef.current!)
            const watchdog = setTimeout(() => {
              try {
                source.stop()
              } catch {}
              done()
            }, 9500)
            source.onended = done
            activeVoiceSourceRef.current = source
            source.start(0)
          })
          finishSpeech()
          return
        }

        if (blobUrl) {
          const playedOk = await new Promise<boolean>((resolve) => {
            let settled = false
            const audio = new Audio(blobUrl)
            audio.volume = 1.0
            activeFallbackVoiceAudioRef.current = audio
            const done = (ok: boolean) => {
              if (!settled) {
                settled = true
                clearTimeout(watchdog)
                audio.onended = null
                audio.onerror = null
                if (activeFallbackVoiceAudioRef.current === audio) {
                  activeFallbackVoiceAudioRef.current = null
                }
                resolve(ok)
              }
            }
            const watchdog = setTimeout(() => {
              try {
                audio.pause()
              } catch {}
              done(false)
            }, 9500)
            audio.onended = () => done(true)
            audio.onerror = () => done(false)
            audio.play().catch(() => done(false))
          })
          if (playedOk) {
            finishSpeech()
            return
          }
        }

        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
          const voices = window.speechSynthesis.getVoices() || []
          const safeFemale = pickStrictFemaleBrowserVoice(voices, activeLang)
          if (safeFemale) {
            const phrase = getBeanTimerKorePhrase(productKey, activeLang)
            await new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (!settled) {
                  settled = true
                  clearTimeout(watchdog)
                  resolve()
                }
              }
              const utter = new SpeechSynthesisUtterance(phrase)
              utter.voice = safeFemale
              utter.lang = safeFemale.lang || (activeLang === 'en' ? 'en-US' : 'es-MX')
              utter.rate = 0.96
              utter.volume = 1.0
              const watchdog = setTimeout(done, 8500)
              utter.onend = done
              utter.onerror = done
              window.speechSynthesis.cancel()
              window.speechSynthesis.speak(utter)
            })
          }
        }
      } catch {
        // Garantizar siempre restauración de alarma
      } finally {
        finishSpeech()
      }
    },
    [
      ensureAudioContextUnlocked,
      isMuted,
      language,
      loadKoreVoiceClip,
      setAlarmDuckingState,
      startContinuousLoudAlarmLoop,
    ]
  )

  const persistLocalChannels = useCallback(
    (nextChannels: BeanChannelsStateMap) => {
      if (!storeId || typeof window === 'undefined') return
      safeLocalStorageSet(`teg_bean_timer_active_${storeId}`, JSON.stringify(nextChannels), {
        activeStoreId: storeId,
      })
    },
    [storeId]
  )

  const syncFromServer = useCallback(async () => {
    if (!storeId) return
    try {
      const res = await fetchBeanTimerAuth(
        `/api/preparador/bean-timer?storeId=${encodeURIComponent(storeId)}&_t=${Date.now()}`
      )
      if (!res.ok) return
      const data = await res.json()
      if (!data?.success) return

      if (data.presets) {
        setPresets(sanitizeBeanPresetMap(data.presets))
      }
      if (Array.isArray(data.todayHistory)) {
        const currentBizDate = resolveBeanBusinessContext().businessDate
        setTodayHistory(
          data.todayHistory.filter((h: any) => String(h.business_date) === currentBizDate)
        )
      }
      if (data.activeChannels) {
        setChannels((prev) => {
          const merged = createEmptyBeanChannelsMap()
          const currentNow = Date.now()
          for (const ch of BEAN_TIMER_CHANNELS) {
            const serverSession = data.activeChannels[ch] || null
            const localSession = prev[ch] || null
            const isClosingNow = currentNow < recentlyClosedUntilRef.current[ch]
            if (isClosingNow && !localSession) {
              merged[ch] = null
            } else if (serverSession) {
              merged[ch] = serverSession
            } else if (
              localSession &&
              !localSession.logId &&
              currentNow - localSession.startedAtMs < 15_000
            ) {
              merged[ch] = localSession
            } else {
              merged[ch] = null
            }
          }
          persistLocalChannels(merged)
          return merged
        })
      }
    } catch (err) {
      console.warn('[BeanCookingTimerTFS4] Usando estado local mientras regresa conexión:', err)
    }
  }, [fetchBeanTimerAuth, persistLocalChannels, storeId])

  useEffect(() => {
    if (!storeId || typeof window === 'undefined') return
    try {
      const raw = localStorage.getItem(`teg_bean_timer_active_${storeId}`)
      if (raw) {
        const parsed = JSON.parse(raw)
        const restored = createEmptyBeanChannelsMap()
        const currentNow = Date.now()
        for (const ch of BEAN_TIMER_CHANNELS) {
          const candidate = parsed?.[ch]
          if (
            candidate &&
            isValidBeanChannelId(candidate.channelId) &&
            isValidBeanProductKey(candidate.productKey) &&
            Number.isFinite(Number(candidate.expectedEndAtMs)) &&
            currentNow - Number(candidate.startedAtMs || currentNow) <= MAX_ACTIVE_BEAN_TIMER_AGE_MS
          ) {
            const canonicalCh = getChannelForProduct(candidate.productKey)
            restored[canonicalCh] = { ...candidate, channelId: canonicalCh }
          }
        }
        setChannels(restored)
      } else {
        setChannels(createEmptyBeanChannelsMap())
      }
    } catch {
      setChannels(createEmptyBeanChannelsMap())
    }

    void syncFromServer()
  }, [storeId, syncFromServer])

  const hasAnyActiveChannel = useMemo(
    () => BEAN_TIMER_CHANNELS.some((ch) => Boolean(channels[ch])),
    [channels]
  )

  // Fallback polling adaptativo sobre Realtime (120s activos / 300s en reposo)
  useEffect(() => {
    if (!storeId || typeof window === 'undefined') return
    const pollMs = hasAnyActiveChannel ? 120_000 : 300_000
    const pollId = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void syncFromServer()
      }
    }, pollMs)
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void syncFromServer()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      clearInterval(pollId)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [storeId, syncFromServer, hasAnyActiveChannel])

  // Suscripción Supabase Realtime (logs + presets globales + presets editados por el Manager de esta sucursal)
  useEffect(() => {
    if (!storeId) return
    const numericId = Number(storeId)
    if (!Number.isFinite(numericId) || numericId <= 0) return

    const channel = supabase
      .channel(`bean-timer-sync-${numericId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'bean_cooking_logs',
          filter: `store_id=eq.${numericId}`,
        },
        () => {
          void syncFromServer()
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'bean_timer_presets',
        },
        () => {
          void syncFromServer()
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'bean_timer_store_presets',
          filter: `store_id=eq.${numericId}`,
        },
        () => {
          void syncFromServer()
        }
      )
      .subscribe()

    return () => {
      void supabase.removeChannel(channel)
    }
  }, [storeId, supabase, syncFromServer])

  // Reloj 250ms SOLO cuando hay >= 1 cronómetro activo o sonando (0 re-renders en reposo)
  useEffect(() => {
    if (!hasAnyActiveChannel) return
    setNowMs(Date.now())
    const tick = setInterval(() => {
      setNowMs(Date.now())
    }, 250)
    return () => clearInterval(tick)
  }, [hasAnyActiveChannel])

  // Snapshots en vivo de los 3 cronómetros dedicados (T1 Olla, T2 Molidos, T3 Champurrado)
  const effectiveIdleChampBags: ChampurradoBagBatchOption = t3LocalSelectedBags
  const inferBagsFromTargetSeconds = useCallback(
    (targetSec: number | undefined | null): ChampurradoBagBatchOption => {
      const n = Math.round(Number(targetSec) || 0)
      if (n <= 0) return t3ActiveBagsRef.current
      if (Math.abs(n - presets.CHAMPURRADO_3) <= 5) return 3
      if (Math.abs(n - presets.CHAMPURRADO_2) <= 5) return 2
      if (Math.abs(n - presets.CHAMPURRADO) <= 5) return 1
      return t3ActiveBagsRef.current
    },
    [presets]
  )
  const champIdlePresetSeconds = useMemo(
    () => getChampurradoPresetSecondsForBags(presets, effectiveIdleChampBags),
    [presets, effectiveIdleChampBags]
  )

  const onPresetsChangeRef = useRef(onPresetsChange)
  onPresetsChangeRef.current = onPresetsChange

  useEffect(() => {
    onPresetsChangeRef.current?.(presets)
  }, [presets])

  useEffect(() => {
    if (!externalPresetsOverride) return
    const nextSanitized = sanitizeBeanPresetMap(externalPresetsOverride)
    setPresets((prev) => {
      if (
        prev.FRIJOLES_OLLA === nextSanitized.FRIJOLES_OLLA &&
        prev.FRIJOLES_MOLIDOS === nextSanitized.FRIJOLES_MOLIDOS &&
        prev.CHAMPURRADO === nextSanitized.CHAMPURRADO &&
        prev.CHAMPURRADO_2 === nextSanitized.CHAMPURRADO_2 &&
        prev.CHAMPURRADO_3 === nextSanitized.CHAMPURRADO_3
      ) {
        return prev
      }
      return nextSanitized
    })
  }, [externalPresetsOverride])

  const channelSnapshots = useMemo(
    () =>
      BEAN_TIMER_CHANNELS.map((ch) => {
        const prod = getProductForChannel(ch)
        const idleSec = prod === 'CHAMPURRADO' ? champIdlePresetSeconds : presets[prod]
        return evaluateChannelLiveSnapshot(ch, channels[ch], nowMs, idleSec)
      }),
    [channels, nowMs, presets, champIdlePresetSeconds]
  )

  const alarmingSnapshots = useMemo(
    () => getAlarmingChannelsOrdered(channels, nowMs),
    [channels, nowMs]
  )

  const anyActiveOrAlarming = useMemo(
    () => channelSnapshots.some((s) => s.state !== 'IDLE'),
    [channelSnapshots]
  )

  const onChampSnapshotRef = useRef(onChampurradoSnapshotChange)
  onChampSnapshotRef.current = onChampurradoSnapshotChange
  const onChampDirectStartRef = useRef(onChampurradoDirectStart)
  onChampDirectStartRef.current = onChampurradoDirectStart
  const onChampCancelRef = useRef(onChampurradoCancel)
  onChampCancelRef.current = onChampurradoCancel
  const onChampCompleteRef = useRef(onChampurradoComplete)
  onChampCompleteRef.current = onChampurradoComplete
  const onExternalConsumedRef = useRef(onExternalChampurradoStartConsumed)
  onExternalConsumedRef.current = onExternalChampurradoStartConsumed
  const onChampActiveBagsChangeRef = useRef(onChampurradoActiveBagsChange)
  onChampActiveBagsChangeRef.current = onChampurradoActiveBagsChange

  const t3ChannelSnapshot = useMemo(
    () => channelSnapshots.find((s) => s.productKey === 'CHAMPURRADO' || s.channelId === 'T3') || null,
    [channelSnapshots]
  )
  const runningChampBags: ChampurradoBagBatchOption = useMemo(() => {
    if (t3ChannelSnapshot && t3ChannelSnapshot.state !== 'IDLE') {
      return inferBagsFromTargetSeconds(t3ChannelSnapshot.session?.targetSeconds)
    }
    return effectiveIdleChampBags
  }, [t3ChannelSnapshot, effectiveIdleChampBags, inferBagsFromTargetSeconds])

  useEffect(() => {
    if (!t3ChannelSnapshot || !onChampSnapshotRef.current) return
    onChampSnapshotRef.current({
      state: t3ChannelSnapshot.state,
      remainingSeconds: t3ChannelSnapshot.remainingSeconds,
      overtimeSeconds: t3ChannelSnapshot.overtimeSeconds,
      targetSeconds: t3ChannelSnapshot.session?.targetSeconds ?? champIdlePresetSeconds,
      cookingBags: t3ChannelSnapshot.state !== 'IDLE' ? runningChampBags : 0,
    })
  }, [
    t3ChannelSnapshot?.state,
    t3ChannelSnapshot?.remainingSeconds,
    t3ChannelSnapshot?.overtimeSeconds,
    t3ChannelSnapshot?.session?.targetSeconds,
    champIdlePresetSeconds,
    runningChampBags,
  ])

  useEffect(() => {
    if (!storeId || alarmingSnapshots.length === 0) return
    for (const snap of alarmingSnapshots) {
      const sess = snap.session
      if (!sess) continue
      const uniqueKey = sess.logId || `${sess.channelId}_${sess.startedAtMs}`
      if (alarmNotifiedDbSetRef.current.has(uniqueKey)) continue
      alarmNotifiedDbSetRef.current.add(uniqueKey)

      fetchBeanTimerAuth('/api/preparador/bean-timer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId,
          action: 'ALARM_TRIGGERED',
          channelId: sess.channelId,
          logId: sess.logId,
        }),
      }).catch(() => {})
    }
  }, [alarmingSnapshots, fetchBeanTimerAuth, storeId])

  const primaryAlarmChannel = alarmingSnapshots[0] || null
  const hasBeanAlarmActive = Boolean(primaryAlarmChannel)
  const onBeanAlarmActiveChangeRef = useRef(onBeanAlarmActiveChange)
  onBeanAlarmActiveChangeRef.current = onBeanAlarmActiveChange
  useEffect(() => {
    onBeanAlarmActiveChangeRef.current?.(hasBeanAlarmActive)
  }, [hasBeanAlarmActive])
  useEffect(() => {
    return () => {
      onBeanAlarmActiveChangeRef.current?.(false)
    }
  }, [])
  const latestAlarmingRef = useRef(alarmingSnapshots)
  latestAlarmingRef.current = alarmingSnapshots

  const alarmingSignature = useMemo(
    () =>
      alarmingSnapshots
        .map((s) => `${s.channelId}:${s.session?.productKey || ''}:${s.session?.startedAtMs || 0}`)
        .join('|'),
    [alarmingSnapshots]
  )

  useEffect(() => {
    if (!alarmingSignature || isMuted) {
      if (!alarmingSignature) {
        announcedSessionKeysRef.current.clear()
      }
      stopAllBeanAlarmAudio()
      return
    }

    const currentGen = alarmSessionGenRef.current
    void startContinuousLoudAlarmLoop(currentGen)

    const pickNextCalloutTarget = () => {
      const list = latestAlarmingRef.current
      if (!list || list.length === 0) return null

      for (const snap of list) {
        if (!snap.session) continue
        const sKey = `${snap.channelId}:${snap.session.startedAtMs}`
        if (!announcedSessionKeysRef.current.has(sKey)) {
          announcedSessionKeysRef.current.add(sKey)
          return snap
        }
      }

      const idx = calloutRotationRef.current % list.length
      calloutRotationRef.current += 1
      return list[idx] || list[0]
    }

    const initialVoiceTimer = setTimeout(() => {
      const target = pickNextCalloutTarget()
      if (target?.session) {
        void playKoreKitchenCallout(target.session.productKey, currentGen)
      }
    }, 1400)

    const repeatVoiceInterval = setInterval(() => {
      if (isVoiceSpeakingRef.current) return
      const target = pickNextCalloutTarget()
      if (target?.session) {
        void playKoreKitchenCallout(target.session.productKey, currentGen)
      }
    }, 6500)

    return () => {
      clearTimeout(initialVoiceTimer)
      clearInterval(repeatVoiceInterval)
    }
  }, [
    alarmingSignature,
    isMuted,
    playKoreKitchenCallout,
    startContinuousLoudAlarmLoop,
    stopAllBeanAlarmAudio,
  ])

  const POST_START_CANCEL_LOCK_MS = 1500
  const CANCEL_CONFIRM_ARM_DELAY_MS = 400

  const armCancelConfirmation = useCallback((ch: BeanTimerChannelId) => {
    if (Date.now() - lastStartedAtMsByChannelRef.current[ch] < POST_START_CANCEL_LOCK_MS) return
    if (cancelResetTimeoutRef.current) clearTimeout(cancelResetTimeoutRef.current)
    cancelArmedAtMsRef.current = Date.now()
    setConfirmCancelChannel(ch)
    cancelResetTimeoutRef.current = setTimeout(() => {
      setConfirmCancelChannel(null)
    }, 4000)
  }, [])

  useEffect(() => {
    return () => {
      if (cancelResetTimeoutRef.current) clearTimeout(cancelResetTimeoutRef.current)
      if (timerErrorTimeoutRef.current) clearTimeout(timerErrorTimeoutRef.current)
    }
  }, [])

  /**
   * Inicia directamente el cronómetro dedicado del producto (`FRIJOLES_MOLIDOS` / `FRIJOLES_OLLA` / `CHAMPURRADO`).
   */
  const handleStartProductTimer = useCallback(
    async (
      productKey: BeanProductKey,
      options?: { fromExternalRequest?: boolean; champurradoBags?: ChampurradoBagBatchOption }
    ) => {
      ensureAudioContextUnlocked()
      const targetChannel = getChannelForProduct(productKey)
      if (channels[targetChannel]) return

      playTactileBeep(1175, 85)
      const startMs = Date.now()
      const startGen = ++channelOpGenRef.current[targetChannel]
      lastStartedAtMsByChannelRef.current[targetChannel] = startMs
      recentlyClosedUntilRef.current[targetChannel] = 0
      const effectiveChampBags: ChampurradoBagBatchOption =
        options?.champurradoBags ?? effectiveIdleChampBags
      if (productKey === 'CHAMPURRADO') {
        t3ActiveBagsRef.current = effectiveChampBags
        setT3LocalSelectedBags(effectiveChampBags)
      }
      const durationSec =
        productKey === 'CHAMPURRADO'
          ? getChampurradoPresetSecondsForBags(presets, effectiveChampBags)
          : presets[productKey]
      const { businessDate, shiftPeriod } = resolveBeanBusinessContext(startMs)

      if (productKey === 'CHAMPURRADO' && !options?.fromExternalRequest) {
        onChampDirectStartRef.current?.(durationSec, effectiveChampBags)
      }

      const optimisticSession = {
        logId: null,
        channelId: targetChannel,
        productKey,
        targetSeconds: durationSec,
        startedAtMs: startMs,
        expectedEndAtMs: startMs + durationSec * 1000,
        alarmTriggeredAtMs: null,
        businessDate,
        shiftPeriod,
      }

      setChannels((prev) => {
        const next = { ...prev, [targetChannel]: optimisticSession }
        persistLocalChannels(next)
        return next
      })
      setNowMs(startMs)

      const startJob = (async (): Promise<{ ok: boolean; logId: string | null }> => {
        try {
          const res = await fetchBeanTimerAuth('/api/preparador/bean-timer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              storeId,
              action: 'START',
              channelId: targetChannel,
              productKey,
              ...(productKey === 'CHAMPURRADO' ? { champurradoBags: effectiveChampBags } : {}),
              clientStartedAtMs: startMs,
            }),
          })

          const data = await res.json().catch(() => null)
          const resolvedLogId: string | null = data?.session?.logId
            ? String(data.session.logId)
            : data?.existingSession?.logId
              ? String(data.existingSession.logId)
              : null

          // Si el usuario ya canceló o cerró este canal mientras START iba en vuelo, devolver logId al cierre para evitar fantasmas
          if (channelOpGenRef.current[targetChannel] !== startGen) {
            return { ok: res.ok, logId: resolvedLogId }
          }

          if (res.ok && data?.session) {
            setChannels((prev) => {
              const cur = prev[targetChannel]
              if (!cur || cur.startedAtMs !== startMs) return prev
              const next = { ...prev, [targetChannel]: data.session }
              persistLocalChannels(next)
              return next
            })
            return { ok: true, logId: resolvedLogId }
          }

          if (res.status === 409 && data?.existingSession) {
            setChannels((prev) => {
              const next = { ...prev, [targetChannel]: data.existingSession }
              persistLocalChannels(next)
              return next
            })
            return { ok: true, logId: resolvedLogId }
          }

          // Fallo real (500 / 401 / etc.): revertir y mostrar error claro
          setChannels((prev) => {
            const cur = prev[targetChannel]
            if (!cur || cur.startedAtMs !== startMs) return prev
            const next = { ...prev, [targetChannel]: null }
            persistLocalChannels(next)
            return next
          })
          showTimerError(t('prep.beanTimer.startFailedToast'))
          void syncFromServer()
          return { ok: false, logId: null }
        } catch (err) {
          console.warn('[BeanCookingTimerTFS4] Error iniciando cronómetro:', err)
          if (channelOpGenRef.current[targetChannel] === startGen) {
            setChannels((prev) => {
              const cur = prev[targetChannel]
              if (!cur || cur.startedAtMs !== startMs) return prev
              const next = { ...prev, [targetChannel]: null }
              persistLocalChannels(next)
              return next
            })
            showTimerError(t('prep.beanTimer.startFailedToast'))
            void syncFromServer()
          }
          return { ok: false, logId: null }
        }
      })()

      pendingStartPromiseRef.current[targetChannel] = startJob
      try {
        await startJob
      } finally {
        if (pendingStartPromiseRef.current[targetChannel] === startJob) {
          pendingStartPromiseRef.current[targetChannel] = null
        }
      }
    },
    [
      channels,
      effectiveIdleChampBags,
      ensureAudioContextUnlocked,
      fetchBeanTimerAuth,
      persistLocalChannels,
      playTactileBeep,
      presets,
      showTimerError,
      storeId,
      syncFromServer,
      t,
    ]
  )

  const lastExternalChampSeqRef = useRef<number>(0)
  useEffect(() => {
    if (!externalChampurradoStartRequest) return
    const nextSeq = Number(externalChampurradoStartRequest.seq)
    if (!Number.isFinite(nextSeq) || nextSeq <= lastExternalChampSeqRef.current) return
    lastExternalChampSeqRef.current = nextSeq
    onExternalConsumedRef.current?.(nextSeq)
    const t3Ch = getChannelForProduct('CHAMPURRADO')
    if (!channels[t3Ch]) {
      void handleStartProductTimer('CHAMPURRADO', {
        fromExternalRequest: true,
        champurradoBags: externalChampurradoStartRequest.bags,
      })
    }
  }, [externalChampurradoStartRequest, channels, handleStartProductTimer])

  const handleCloseChannel = useCallback(
    async (channelId: BeanTimerChannelId, mode: 'COMPLETE' | 'CANCEL') => {
      ensureAudioContextUnlocked()
      const activeSession = channels[channelId]
      if (!activeSession) return
      if (
        mode === 'CANCEL' &&
        Date.now() - lastStartedAtMsByChannelRef.current[channelId] < POST_START_CANCEL_LOCK_MS
      ) {
        return
      }

      const isChampChannel = activeSession.productKey === 'CHAMPURRADO' || channelId === 'T3'
      const closeGen = ++channelOpGenRef.current[channelId]
      recentlyClosedUntilRef.current[channelId] = Date.now() + 8000
      const inFlightStart = pendingStartPromiseRef.current[channelId]

      const nextChannelsSnapshot = { ...channels, [channelId]: null }
      const remainingAlarming = getAlarmingChannelsOrdered(nextChannelsSnapshot, Date.now())
      if (remainingAlarming.length === 0) {
        stopAllBeanAlarmAudio()
      }
      playTactileBeep(mode === 'COMPLETE' ? 880 : 520, 100)

      setConfirmCancelChannel(null)
      setChannels((prev) => {
        const next = { ...prev, [channelId]: null }
        persistLocalChannels(next)
        return next
      })

      let resolvedLogId: string | null = activeSession.logId
      if (!resolvedLogId && inFlightStart) {
        const settled = await Promise.race([
          inFlightStart,
          new Promise<{ ok: boolean; logId: string | null }>((resolve) =>
            setTimeout(() => resolve({ ok: false, logId: null }), 4500)
          ),
        ])
        if (settled.logId) {
          resolvedLogId = settled.logId
        }
      }

      if (isChampChannel) {
        if (mode === 'COMPLETE') {
          onChampCompleteRef.current?.()
        } else {
          onChampCancelRef.current?.()
        }
      }

      try {
        const res = await fetchBeanTimerAuth('/api/preparador/bean-timer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storeId,
            action: mode,
            channelId,
            logId: resolvedLogId,
          }),
        })
        const data = await res.json().catch(() => null)
        if (channelOpGenRef.current[channelId] === closeGen) {
          recentlyClosedUntilRef.current[channelId] = 0
        }
        if (res.ok && data?.log) {
          setTodayHistory((prev) => [
            data.log,
            ...prev.filter((item) => item.id !== data.log.id),
          ])
        } else if (!res.ok) {
          showTimerError(
            mode === 'CANCEL'
              ? t('prep.beanTimer.cancelFailedToast')
              : t('prep.beanTimer.completeFailedToast')
          )
          void syncFromServer()
        } else {
          void syncFromServer()
        }
      } catch {
        if (channelOpGenRef.current[channelId] === closeGen) {
          recentlyClosedUntilRef.current[channelId] = 0
        }
        showTimerError(
          mode === 'CANCEL'
            ? t('prep.beanTimer.cancelFailedToast')
            : t('prep.beanTimer.completeFailedToast')
        )
        void syncFromServer()
      }
    },
    [
      channels,
      ensureAudioContextUnlocked,
      fetchBeanTimerAuth,
      persistLocalChannels,
      playTactileBeep,
      showTimerError,
      stopAllBeanAlarmAudio,
      storeId,
      syncFromServer,
      t,
    ]
  )

  const completedTodayCounts = useMemo(() => {
    let molidos = 0
    let olla = 0
    let champurrado = 0
    let other = 0
    for (const row of todayHistory) {
      if (row.status !== 'COMPLETED') continue
      if (row.product_key === 'FRIJOLES_MOLIDOS') molidos++
      else if (row.product_key === 'FRIJOLES_OLLA') olla++
      else if (row.product_key === 'CHAMPURRADO') champurrado++
      else other++
    }
    return {
      molidos,
      olla,
      champurrado,
      totalCompleted: molidos + olla + champurrado + other,
    }
  }, [todayHistory])

  const normalizedChampBags: ChampurradoBagBatchOption =
    t3ChannelSnapshot && t3ChannelSnapshot.state !== 'IDLE' ? runningChampBags : effectiveIdleChampBags

  const handleSelectT3ChampBags = (bags: ChampurradoBagBatchOption) => {
    playTactileBeep(1046, 55)
    t3ActiveBagsRef.current = bags
    setT3LocalSelectedBags(bags)
    onChampActiveBagsChangeRef.current?.(bags)
  }

  const champT3RunningLabel = useMemo(() => {
    if (normalizedChampBags === 1) return t('champurradoMaestro.t3RunningOneState')
    return t('champurradoMaestro.t3RunningManyState', { count: normalizedChampBags })
  }, [normalizedChampBags, t])

  const champT3WaterLabel = useMemo(() => {
    if (normalizedChampBags === 1) return t('champurradoMaestro.t3CreditOneWater')
    return t('champurradoMaestro.t3CreditManyWater', { count: normalizedChampBags })
  }, [normalizedChampBags, t])

  // Promesa inquebrantable: los 3 cronómetros (#1, #2, #3) JAMÁS se ocultan ni devuelven null
  const showT3ChampBoilAlarm = Boolean(
    champurradoBoilAlert?.active &&
      !champurradoBoilAlert.snoozed &&
      t3ChannelSnapshot?.state === 'IDLE'
  )
  const isT3ChampBoilUrgent = Boolean(
    showT3ChampBoilAlarm && (champurradoBoilAlert?.urgent || champurradoBoilAlert?.expired6h)
  )
  const t3BoilAlarmBags = champurradoBoilAlert?.bags ?? effectiveIdleChampBags
  const t3BoilAlarmBagsLabel =
    t3BoilAlarmBags === 1
      ? t('champurradoMaestro.oneBag')
      : t('champurradoMaestro.nBags', { count: t3BoilAlarmBags })
  const t3BoilAlarmCallout = champurradoBoilAlert?.expired6h
    ? t('champurradoMaestro.t3AlarmCalloutExpired', { bags: t3BoilAlarmBagsLabel })
    : isT3ChampBoilUrgent
      ? t('champurradoMaestro.t3AlarmCalloutUrgent', { bags: t3BoilAlarmBagsLabel })
      : t('champurradoMaestro.t3AlarmCalloutAmber', { bags: t3BoilAlarmBagsLabel })
  const showCrownChampBoilAlert = Boolean(!primaryAlarmChannel && showT3ChampBoilAlarm)

  const neutralBtnClass = isDark
    ? 'bg-[#23272F] hover:bg-[#2C313B] text-[#F5F2EB] border border-[#343944] border-b-[3px] border-b-[#090A0C]'
    : 'bg-white hover:bg-[#F7F4EE] text-[#171614] border border-[#D8D0C2] border-b-[3px] border-b-[#BFB5A3]'

  return (
    <div className="w-full h-full min-h-0 flex flex-col select-none relative">
      <audio ref={backupAudioRef} src={BEAN_TIMER_ALARM_SOUND_URL} loop preload="auto" className="hidden" />

      {/* BOTÓN SUPERIOR CORONA (Paro inmediato de alarma de cocción O aviso de poner Champurrado) */}
      <div className="flex justify-center -mb-2 z-10 px-5 shrink-0">
        <button
          type="button"
          disabled={!primaryAlarmChannel && !showCrownChampBoilAlert}
          {...(primaryAlarmChannel
            ? bindInstantTap(
                `timer-crown-stop-${primaryAlarmChannel.channelId}`,
                () => void handleCloseChannel(primaryAlarmChannel.channelId, 'COMPLETE')
              )
            : showCrownChampBoilAlert
              ? bindInstantTap('timer-crown-focus-champ', () => {
                  onFocusChampurradoTab?.()
                })
              : {})}
          className={`relative w-full max-w-md rounded-t-2xl px-4 py-1.5 lg:py-2 border-t-2 border-x-2 font-black uppercase tracking-wider text-[11px] lg:text-xs transition-all touch-manipulation flex items-center justify-center gap-2 ${
            primaryAlarmChannel && primaryAlarmChannel.session
              ? 'bg-[#DC2626] hover:bg-[#B91C1C] border-white text-white shadow-[0_-6px_28px_rgba(220,38,38,0.65)] animate-bounce cursor-pointer active:scale-95'
              : showCrownChampBoilAlert
                ? isT3ChampBoilUrgent
                  ? 'bg-[#DC2626] hover:bg-[#B91C1C] border-[#FEF08A] text-white shadow-[0_-4px_20px_rgba(220,38,38,0.45)] cursor-pointer active:scale-95'
                  : 'bg-[#D97706] hover:bg-[#B45309] border-[#FDE68A] text-white shadow-[0_-4px_16px_rgba(217,119,6,0.35)] cursor-pointer active:scale-95'
                : isDark
                  ? 'bg-[#1B1D21] border-[#2C3038] text-[#9CA3AF] cursor-default'
                  : 'bg-[#E8E2D6] border-[#D8D0C2] text-[#5C574F] cursor-default'
          }`}
        >
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              primaryAlarmChannel || showCrownChampBoilAlert
                ? 'bg-white animate-ping'
                : isDark
                  ? 'bg-[#4B5563]'
                  : 'bg-[#BFB5A3]'
            }`}
          />
          <span className="truncate">
            {primaryAlarmChannel && primaryAlarmChannel.session
              ? t('prep.beanTimer.stopAlarmTopBtn', {
                  product: getProductLabel(primaryAlarmChannel.session.productKey),
                })
              : showCrownChampBoilAlert
                ? t('champurradoMaestro.alarmCrownStartBoil', { bags: t3BoilAlarmBagsLabel })
                : t('prep.beanTimer.stopAlarmIdleTopBtn')}
          </span>
        </button>
      </div>

      {/* CARCASA PRINCIPAL DE LOS 3 CRONÓMETROS (Warm Ceramic Día / Comal Graphite Noche) */}
      <div
        className={`flex-1 min-h-0 rounded-2xl border p-2.5 lg:p-3 flex flex-col justify-between relative overflow-hidden transition-colors ${
          primaryAlarmChannel
            ? isDark
              ? 'bg-[#181A1F] border-2 border-[#EF4444] shadow-[0_0_45px_rgba(239,68,68,0.3)]'
              : 'bg-white border-2 border-[#DC2626] shadow-[0_0_32px_rgba(220,38,38,0.18)]'
            : isDark
              ? 'bg-[#181A1F] border-[#2C3038]'
              : 'bg-white border-[#D8D0C2] shadow-xs'
        }`}
      >
        {/* Cabecera */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5 lg:mb-2.5 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-1.5 h-5 lg:h-6 rounded-full bg-[#C8371A] shrink-0" />
            <div className="px-2 py-0.5 rounded-md bg-[#C8371A] text-white font-black text-xs tracking-wider shrink-0">
              3×
            </div>
            <div className="min-w-0">
              <h2
                className={`text-[clamp(0.92rem,1.3vw,1.15rem)] font-black tracking-tight uppercase leading-tight truncate ${
                  isDark ? 'text-[#F5F2EB]' : 'text-[#171614]'
                }`}
              >
                {t('prep.beanTimer.title')}
              </h2>
              <p
                className={`hidden xl:block text-xs font-semibold truncate ${
                  isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                }`}
              >
                {t('prep.beanTimer.subtitle')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!canEditOnPc && (
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[10px] sm:text-xs font-black tracking-wide ${
                  isDark
                    ? 'bg-[#122E1F] border-[#1E4D33] text-[#86EFAC]'
                    : 'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D]'
                }`}
              >
                <Lock size={12} className="shrink-0" />
                <span className="hidden sm:inline">{t('prep.beanTimer.lockedBadge')}</span>
              </span>
            )}

            {canEditOnPc && (
              <button
                type="button"
                onClick={() => setShowSettingsModal(true)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-black cursor-pointer transition-colors ${
                  isDark
                    ? 'bg-[#33230B] hover:bg-[#442E0E] border-[#6E4912] text-[#FCD34D]'
                    : 'bg-[#FEF3C7] hover:bg-[#FDE68A] border-[#E5B84B] text-[#92400E]'
                }`}
                title={t('prep.beanTimer.adminModalTitle')}
              >
                <Settings2 size={14} />
                <span>{t('prep.beanTimer.adminSettingsBtn')}</span>
              </button>
            )}

            {onToggleMaximize && (
              <button
                type="button"
                onClick={onToggleMaximize}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-black cursor-pointer active:translate-y-[1px] transition-colors ${neutralBtnClass}`}
              >
                {isTimerMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                <span className="hidden xl:inline">
                  {isTimerMaximized
                    ? t('prep.beanTimer.showSplitView')
                    : t('prep.beanTimer.expandTimerOnly')}
                </span>
              </button>
            )}
          </div>
        </div>

        {/* Error visible de red/servidor al iniciar, cancelar o apagar */}
        <AnimatePresence>
          {timerErrorToast && (
            <motion.div
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              className="mb-2 px-3 py-1.5 rounded-xl border border-[#C8371A] bg-[#FDECE8] dark:bg-[#3A1614] dark:border-[#EF4444] text-[#9A2711] dark:text-[#FCA5A5] text-xs font-black flex items-center justify-between gap-2 shrink-0"
            >
              <span className="truncate">{timerErrorToast}</span>
              <button
                type="button"
                onClick={() => setTimerErrorToast(null)}
                aria-label={t('prep.beanTimer.closeBtn')}
                className="w-6 h-6 rounded-md flex items-center justify-center shrink-0 cursor-pointer"
              >
                <X size={14} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Aviso de tiempos guardados */}
        <AnimatePresence>
          {savedBanner && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className={`mb-2.5 px-3.5 py-2 rounded-xl border text-xs sm:text-sm font-black flex items-center gap-2 shrink-0 ${
                isDark
                  ? 'bg-[#122E1F] border-[#1E4D33] text-[#86EFAC]'
                  : 'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D]'
              }`}
            >
              <CheckCircle2 size={16} className="shrink-0" />
              <span>{t('prep.beanTimer.adminSavedToast')}</span>
            </motion.div>
          )}
        </AnimatePresence>

        {/* LOS 3 CRONÓMETROS DEDICADOS (ORDEN FÍSICO: 1. FRIJOLES DE LA OLLA | 2. FRIJOLES MOLIDOS | 3. CHAMPURRADO) */}
        <div className="flex-1 flex flex-col gap-1.5 lg:gap-2 my-0.5 min-h-0 justify-between">
          {channelSnapshots.map((snap, idx) => {
            const spec = COOPER_TFS4_CHANNEL_SPECS[snap.channelId]
            const isAlarm = snap.state === 'ALARMING'
            const isRunning = snap.state === 'RUNNING'
            const isIdle = snap.state === 'IDLE'
            const isConfirmingCancel = confirmCancelChannel === snap.channelId
            const isPostStartCancelLocked =
              isRunning && nowMs - lastStartedAtMsByChannelRef.current[snap.channelId] < POST_START_CANCEL_LOCK_MS
            const productTitle = getProductLabel(snap.productKey)
            const isChamp = snap.productKey === 'CHAMPURRADO'
            const isThisT3BoilAlarm = isChamp && isIdle && showT3ChampBoilAlarm
            const presetSeconds = isChamp ? champIdlePresetSeconds : presets[snap.productKey]

            return (
              <div
                key={snap.channelId}
                style={{
                  borderLeftWidth: '5px',
                  borderLeftColor: isAlarm
                    ? '#DC2626'
                    : isThisT3BoilAlarm
                      ? isT3ChampBoilUrgent
                        ? '#DC2626'
                        : '#D97706'
                      : spec.accentHex,
                }}
                className={`relative flex-1 min-h-[72px] rounded-2xl border px-2.5 lg:px-3.5 py-1.5 lg:py-2 transition-all overflow-hidden flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 lg:gap-2.5 ${
                  isAlarm
                    ? isDark
                      ? 'bg-[#3A1210] border-2 border-[#EF4444] shadow-[0_0_24px_rgba(239,68,68,0.45)]'
                      : 'bg-[#FEF2F2] border-2 border-[#DC2626] shadow-[0_0_20px_rgba(220,38,38,0.22)]'
                    : isThisT3BoilAlarm
                      ? isT3ChampBoilUrgent
                        ? isDark
                          ? 'bg-[#2E1312] border-2 border-[#EF4444]'
                          : 'bg-[#FEF2F2] border-2 border-[#DC2626]'
                        : isDark
                          ? 'bg-[#2C200D] border-2 border-[#F59E0B]'
                          : 'bg-[#FFFBEB] border-2 border-[#D97706]'
                      : isRunning
                        ? isDark
                          ? `bg-[#1B1D21] border-2 ${spec.rowActiveBorder}`
                          : `bg-white border-2 ${spec.rowActiveBorderLight} shadow-sm`
                        : isDark
                          ? 'bg-[#111214] border-[#2C3038] border-b-[3px] border-b-[#090A0C]'
                          : 'bg-[#FAF8F4] border-[#D8D0C2] border-b-[3px] border-b-[#BFB5A3]'
                }`}
              >
                {isThisT3BoilAlarm && (
                  <div
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-0 rounded-2xl border-[3px] z-20 ${
                      isT3ChampBoilUrgent
                        ? 'border-[#DC2626] teg-champ-alarm-ring-urgent'
                        : 'border-[#D97706] teg-champ-alarm-ring-amber'
                    }`}
                  />
                )}
                {/* Barra de progreso inferior cuando está corriendo */}
                {isRunning && (
                  <div
                    className={`absolute bottom-0 left-0 right-0 h-1.5 ${
                      isDark ? 'bg-[#23272F]' : 'bg-[#E8E2D6]'
                    }`}
                  >
                    <div
                      className={`h-full transition-all duration-300 ${spec.progressBar}`}
                      style={{ width: `${snap.progressPct}%` }}
                    />
                  </div>
                )}

                {/* Izquierda: Identidad del producto + estado */}
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <div
                    className={`w-9 h-9 lg:w-10 lg:h-10 rounded-xl border flex items-center justify-center font-black text-base shadow-xs shrink-0 ${spec.badgeBg} ${spec.badgeBorder} ${spec.badgeText}`}
                  >
                    {isChamp ? <Coffee size={18} /> : <Flame size={18} />}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`text-[10px] font-black uppercase tracking-widest ${
                          isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                        }`}
                      >
                        #{idx + 1}
                      </span>
                      <div
                        className={`w-2.5 h-2.5 rounded-full border ${
                          isAlarm
                            ? `${spec.ledAlarm} animate-ping`
                            : isRunning
                              ? `${spec.ledRunning} animate-pulse`
                              : isDark
                                ? spec.ledIdle
                                : spec.ledIdleLight
                        }`}
                      />
                    </div>
                    <h3
                      className={`text-[clamp(0.95rem,1.35vw,1.25rem)] font-black uppercase tracking-tight leading-tight truncate ${
                        isAlarm
                          ? isDark
                            ? 'text-white'
                            : 'text-[#991B1B]'
                          : isDark
                            ? 'text-[#F5F2EB]'
                            : 'text-[#171614]'
                      }`}
                    >
                      {productTitle}
                    </h3>
                    <div className="mt-0.5 flex flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isAlarm ? (
                          <span className="px-2 py-0.5 rounded-md bg-[#DC2626] text-white font-black text-[10px] uppercase tracking-wider">
                            {t('prep.beanTimer.readyTurnOff')}
                          </span>
                        ) : isRunning ? (
                          <span
                            className={`text-[11px] font-black uppercase tracking-wider ${
                              isChamp
                                ? isDark
                                  ? 'text-[#93C5FD]'
                                  : 'text-[#1D4ED8]'
                                : isDark
                                  ? 'text-[#FCD34D]'
                                  : 'text-[#B45309]'
                            }`}
                          >
                            {isChamp ? champT3RunningLabel : t('prep.beanTimer.cookingInProgress')}
                          </span>
                        ) : (
                          <>
                            <span
                              className={`text-[11px] font-bold uppercase tracking-wider ${
                                isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                              }`}
                            >
                              {t('prep.beanTimer.channelIdle')} · {formatPresetDurationCompact(presetSeconds)}
                            </span>
                            {isChamp && onOpenChampurradoTimes && (
                              <button
                                type="button"
                                {...bindInstantTap('timer-open-champ-times', () => onOpenChampurradoTimes())}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-black uppercase tracking-wide cursor-pointer touch-manipulation ${
                                  isDark
                                    ? 'bg-[#142442] border-[#1D4ED8] text-[#93C5FD] hover:bg-[#1E3A8A]'
                                    : 'bg-[#E8F0FE] border-[#93C5FD] text-[#1D4ED8] hover:bg-[#DBEAFE]'
                                }`}
                              >
                                <Clock size={11} className="shrink-0" />
                                <span>{t('champurradoMaestro.adjustTimesBtn')}</span>
                              </button>
                            )}
                          </>
                        )}
                      </div>

                      {isChamp && (
                        <div className="flex flex-col gap-1">
                          {isThisT3BoilAlarm && (
                            <span
                              className={`self-start px-2 py-0.5 rounded-md text-[10px] lg:text-[11px] font-black uppercase tracking-wide text-white truncate max-w-full ${
                                isT3ChampBoilUrgent ? 'bg-[#DC2626]' : 'bg-[#D97706]'
                              }`}
                            >
                              {t3BoilAlarmCallout}
                            </span>
                          )}
                          {isIdle && (
                            <div className="inline-flex items-center gap-1 flex-wrap">
                              {([1, 2, 3] as ChampurradoBagBatchOption[]).map((bagOpt) => {
                                const isSel = effectiveIdleChampBags === bagOpt
                                const bagMin = Math.max(
                                  1,
                                  Math.round(getChampurradoPresetSecondsForBags(presets, bagOpt) / 60)
                                )
                                const shortKey =
                                  bagOpt === 1
                                    ? 'prep.beanTimer.champBagShort1'
                                    : bagOpt === 2
                                      ? 'prep.beanTimer.champBagShort2'
                                      : 'prep.beanTimer.champBagShort3'
                                return (
                                  <button
                                    key={`t3-bag-${bagOpt}`}
                                    type="button"
                                    aria-label={t('prep.beanTimer.champSelectBagsAria', { count: bagOpt })}
                                    {...bindInstantTap(`timer-t3-bag-${bagOpt}`, () =>
                                      handleSelectT3ChampBags(bagOpt)
                                    )}
                                    className={`h-7 px-2 rounded-lg border text-[11px] font-black tabular-nums cursor-pointer touch-manipulation select-none transition-colors ${
                                      isSel
                                        ? 'bg-[#2563EB] text-white border-[#1D4ED8] shadow-xs'
                                        : isDark
                                          ? 'bg-[#1B1D21] text-[#D1D5DB] border-[#343944] hover:bg-[#23272F]'
                                          : 'bg-white text-[#171614] border-[#D8D0C2] hover:bg-[#FAF8F4]'
                                    }`}
                                  >
                                    {t(shortKey)} · {t('champurradoMaestro.timesMinShort', { minutes: bagMin })}
                                  </button>
                                )
                              })}
                            </div>
                          )}
                          <span
                            className={`text-[11px] font-extrabold truncate ${
                              isAlarm
                                ? isDark
                                  ? 'text-[#FECACA]'
                                  : 'text-[#991B1B]'
                                : isRunning
                                  ? isDark
                                    ? 'text-[#BFDBFE]'
                                    : 'text-[#2563EB]'
                                  : isDark
                                    ? 'text-[#93C5FD]'
                                    : 'text-[#1D4ED8]'
                            }`}
                          >
                            {isIdle
                              ? effectiveIdleChampBags === 1
                                ? t('champurradoMaestro.t3IdleDefaultCredit')
                                : t('champurradoMaestro.t3IdleManyBagsCredit', {
                                    count: effectiveIdleChampBags,
                                  })
                              : isAlarm
                                ? `${champT3RunningLabel} · ${champT3WaterLabel}`
                                : champT3WaterLabel}
                          </span>
                        </div>
                      )}

                      {/* Cancelar separado físicamente a la izquierda/inferior (jamás en la misma caja que INICIAR) */}
                      {isRunning && (
                        <div className="mt-1 flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isPostStartCancelLocked}
                            aria-label={t('prep.beanTimer.cancelBtnAria')}
                            {...(!isPostStartCancelLocked
                              ? bindInstantTap(
                                  isConfirmingCancel
                                    ? `timer-cancel-confirm-${snap.channelId}`
                                    : `timer-cancel-arm-${snap.channelId}`,
                                  () => {
                                    if (isConfirmingCancel) {
                                      if (Date.now() - cancelArmedAtMsRef.current < CANCEL_CONFIRM_ARM_DELAY_MS) {
                                        return
                                      }
                                      void handleCloseChannel(snap.channelId, 'CANCEL')
                                    } else {
                                      playTactileBeep(600, 50)
                                      armCancelConfirmation(snap.channelId)
                                    }
                                  }
                                )
                              : {})}
                            className={`h-8 px-2.5 rounded-lg font-black text-[11px] uppercase tracking-wide transition-colors cursor-pointer touch-manipulation select-none disabled:opacity-45 disabled:cursor-not-allowed ${
                              isConfirmingCancel
                                ? 'bg-[#DC2626] border-2 border-[#FCA5A5] text-white shadow-sm ml-4'
                                : neutralBtnClass
                            }`}
                          >
                            {isPostStartCancelLocked
                              ? t('prep.beanTimer.justStartedWait')
                              : isConfirmingCancel
                                ? t('prep.beanTimer.cancelConfirm')
                                : t('prep.beanTimer.cancelTap1')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Centro: Display LCD HH : MM : SS (clamp fluido para S10 FE 1024×640 / 1152×720) */}
                <div className="flex flex-col items-center justify-center shrink-0">
                  <div
                    className={`font-mono font-black tracking-tight leading-none flex items-baseline gap-0.5 lg:gap-1 [font-feature-settings:'tnum'] ${
                      isTimerMaximized
                        ? 'text-[clamp(2.25rem,3.6vw,3.75rem)]'
                        : 'text-[clamp(1.55rem,2.45vw,2.85rem)]'
                    } ${
                      isAlarm
                        ? isDark
                          ? 'text-[#FECACA] animate-pulse'
                          : 'text-[#B91C1C] animate-pulse'
                        : isRunning
                          ? isDark
                            ? 'text-[#F5F2EB]'
                            : 'text-[#171614]'
                          : isDark
                            ? 'text-[#9CA3AF]'
                            : 'text-[#5C574F]'
                    }`}
                  >
                    <span>{snap.hoursPart}</span>
                    <sup className="text-[10px] sm:text-xs font-bold opacity-60 mr-0.5">
                      {t('prep.beanTimer.hoursUnit')}
                    </sup>
                    <span>{snap.minutesPart}</span>
                    <sup className="text-[10px] sm:text-xs font-bold opacity-60 mr-0.5">
                      {t('prep.beanTimer.minutesUnit')}
                    </sup>
                    <span>{snap.secondsPart}</span>
                    <sup className="text-[10px] sm:text-xs font-bold opacity-60">
                      {t('prep.beanTimer.secondsUnit')}
                    </sup>
                  </div>

                  {isAlarm && snap.formattedOvertime && (
                    <span
                      className={`mt-1 px-2.5 py-0.5 rounded-md font-mono font-black text-xs border [font-feature-settings:'tnum'] ${
                        isDark
                          ? 'bg-black/65 border-red-300 text-red-200'
                          : 'bg-[#DC2626] border-[#991B1B] text-white'
                      }`}
                    >
                      {t('prep.beanTimer.overtimeBadge', { time: snap.formattedOvertime })}
                    </span>
                  )}
                </div>

                {/* Derecha: INICIAR (IDLE) / Indicador pasivo EN COCCIÓN (RUNNING — cero auto-cancel) / APAGAR (ALARMING) */}
                <div className="flex items-center justify-end shrink-0 sm:w-[116px] lg:w-[128px] xl:w-[158px]">
                  {isIdle && (
                    <button
                      type="button"
                      {...bindInstantTap(
                        `timer-start-${snap.channelId}`,
                        () => void handleStartProductTimer(snap.productKey)
                      )}
                      className={`relative w-full h-11 lg:h-12 xl:h-15 px-2.5 lg:px-3.5 rounded-xl border border-b-[4px] active:translate-y-[1px] font-black text-xs lg:text-sm xl:text-base uppercase tracking-wide flex items-center justify-center gap-1.5 shadow-sm cursor-pointer touch-manipulation ${
                        isThisT3BoilAlarm
                          ? isT3ChampBoilUrgent
                            ? 'bg-[#DC2626] hover:bg-[#B91C1C] border-[#FCA5A5] border-b-[#7F1D1D] text-white'
                            : 'bg-[#D97706] hover:bg-[#B45309] border-[#FDE68A] border-b-[#78350F] text-white'
                          : spec.startBtnClass
                      }`}
                    >
                      {isThisT3BoilAlarm && (
                        <span
                          aria-hidden="true"
                          className={`pointer-events-none absolute -inset-[3px] rounded-[14px] border-[3px] ${
                            isT3ChampBoilUrgent
                              ? 'border-[#DC2626] teg-champ-alarm-ring-urgent'
                              : 'border-[#F59E0B] teg-champ-alarm-ring-amber'
                          }`}
                        />
                      )}
                      <Play size={16} className="fill-current shrink-0" />
                      <span>{t('prep.beanTimer.startTimerBtn')}</span>
                    </button>
                  )}

                  {isRunning && (
                    <div
                      aria-hidden="true"
                      className={`w-full h-11 lg:h-12 xl:h-14 px-2 rounded-xl border flex items-center justify-center gap-1.5 font-black text-[11px] lg:text-xs uppercase tracking-wide select-none pointer-events-none ${
                        isChamp
                          ? isDark
                            ? 'bg-[#142442] border-[#1D4ED8] text-[#93C5FD]'
                            : 'bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A]'
                          : isDark
                            ? 'bg-[#33230B] border-[#6E4912] text-[#FCD34D]'
                            : 'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E]'
                      }`}
                    >
                      <Flame size={14} className="shrink-0 animate-pulse" />
                      <span className="truncate">{t('prep.beanTimer.cookingInProgress')}</span>
                    </div>
                  )}

                  {isAlarm && (
                    <button
                      type="button"
                      {...bindInstantTap(
                        `timer-stop-${snap.channelId}`,
                        () => void handleCloseChannel(snap.channelId, 'COMPLETE')
                      )}
                      className="w-full h-11 lg:h-12 xl:h-15 px-2.5 lg:px-3.5 rounded-xl bg-[#DC2626] hover:bg-[#B91C1C] active:scale-95 border-2 border-white border-b-[4px] border-b-[#7F1D1D] text-white font-black text-xs lg:text-sm xl:text-base uppercase tracking-wider shadow-lg cursor-pointer touch-manipulation"
                    >
                      {t('prep.beanTimer.stopChannelBtn')}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        {/* Barra resumen inferior de tandas de hoy (orden físico: Olla | Molidos | Champurrado) + Bitácora */}
        <div
          className={`mt-1.5 lg:mt-2 pt-1.5 lg:pt-2 border-t flex flex-wrap items-center justify-between gap-1.5 text-[11px] lg:text-xs shrink-0 ${
            isDark ? 'border-[#2C3038] text-[#9CA3AF]' : 'border-[#E5DED0] text-[#5C574F]'
          }`}
        >
          <div className="flex flex-wrap items-center gap-1.5 font-extrabold">
            <span
              className={`px-2.5 py-1 rounded-lg border ${
                isDark
                  ? 'bg-[#122E1F] border-[#1E4D33] text-[#86EFAC]'
                  : 'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D]'
              }`}
            >
              {t('prep.beanTimer.summaryOlla', { count: completedTodayCounts.olla })}
            </span>
            <span
              className={`px-2.5 py-1 rounded-lg border ${
                isDark
                  ? 'bg-[#33230B] border-[#6E4912] text-[#FCD34D]'
                  : 'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E]'
              }`}
            >
              {t('prep.beanTimer.summaryMolidos', { count: completedTodayCounts.molidos })}
            </span>
            <span
              className={`px-2.5 py-1 rounded-lg border ${
                isDark
                  ? 'bg-[#142442] border-[#1E3A8A] text-[#93C5FD]'
                  : 'bg-[#E8F0FE] border-[#BFDBFE] text-[#1E3A8A]'
              }`}
            >
              {t('prep.beanTimer.summaryChampurrado', { count: completedTodayCounts.champurrado })}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setShowHistoryModal(true)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-black cursor-pointer active:translate-y-[1px] transition-colors ${neutralBtnClass}`}
          >
            <History size={14} className={isDark ? 'text-[#93C5FD]' : 'text-[#1D4ED8]'} />
            <span>
              {t('prep.beanTimer.historyBtn', { count: completedTodayCounts.totalCompleted })}
            </span>
          </button>
        </div>
      </div>

      {/* MODAL DE BITÁCORA DIARIA */}
      <AnimatePresence>
        {showHistoryModal && (
          <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowHistoryModal(false)}
              className="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 16 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 16 }}
              className={`relative z-10 w-full max-w-3xl max-h-[85vh] border rounded-2xl p-5 sm:p-6 shadow-2xl flex flex-col ${
                isDark
                  ? 'bg-[#181A1F] border-[#2C3038] text-[#F5F2EB]'
                  : 'bg-white border-[#D8D0C2] text-[#171614]'
              }`}
            >
              <div
                className={`flex items-center justify-between gap-4 pb-4 border-b shrink-0 ${
                  isDark ? 'border-[#2C3038]' : 'border-[#E5DED0]'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span className="w-1.5 h-6 rounded-full bg-[#C8371A]" />
                  <h3 className="text-lg sm:text-xl font-black tracking-tight">
                    {t('prep.beanTimer.historyTitle')}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowHistoryModal(false)}
                  className={`w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer ${neutralBtnClass}`}
                >
                  <X size={18} />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto py-4">
                {todayHistory.length === 0 ? (
                  <p
                    className={`text-center py-12 font-semibold ${
                      isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                    }`}
                  >
                    {t('prep.beanTimer.historyEmpty')}
                  </p>
                ) : (
                  <table className="w-full text-left border-collapse text-xs sm:text-sm">
                    <thead>
                      <tr
                        className={`border-b uppercase text-[11px] ${
                          isDark
                            ? 'border-[#2C3038] text-[#9CA3AF]'
                            : 'border-[#E5DED0] text-[#5C574F]'
                        }`}
                      >
                        <th className="py-2.5 pr-3">{t('prep.beanTimer.colChannel')}</th>
                        <th className="py-2.5 px-3">{t('prep.beanTimer.colProduct')}</th>
                        <th className="py-2.5 px-3">{t('prep.beanTimer.colStart')}</th>
                        <th className="py-2.5 px-3">{t('prep.beanTimer.colEnd')}</th>
                        <th className="py-2.5 pl-3 text-right">{t('prep.beanTimer.colResult')}</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${isDark ? 'divide-[#2C3038]' : 'divide-[#EFEAE0]'}`}>
                      {todayHistory.map((row) => {
                        const specKey: BeanTimerChannelId = isValidBeanProductKey(row.product_key)
                          ? getChannelForProduct(row.product_key)
                          : isValidBeanChannelId(row.channel_id)
                            ? row.channel_id
                            : 'T1'
                        const spec = COOPER_TFS4_CHANNEL_SPECS[specKey]
                        const startFmt = new Date(row.started_at).toLocaleTimeString('en-US', {
                          timeZone: 'America/Los_Angeles',
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                        const endFmt = row.completed_at
                          ? new Date(row.completed_at).toLocaleTimeString('en-US', {
                              timeZone: 'America/Los_Angeles',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : '—'
                        const overtime = Number(row.overtime_seconds) || 0

                        return (
                          <tr
                            key={row.id}
                            className={isDark ? 'hover:bg-[#23272F]/60' : 'hover:bg-[#FAF8F4]'}
                          >
                            <td className="py-3 pr-3">
                              <span
                                className={`inline-flex w-7 h-7 rounded-full items-center justify-center text-xs font-black border ${spec.badgeBg} ${spec.badgeBorder} ${spec.badgeText}`}
                              >
                                {specKey}
                              </span>
                            </td>
                            <td className="py-3 px-3 font-extrabold">
                              {getProductLabel(row.product_key)}
                            </td>
                            <td
                              className={`py-3 px-3 font-mono ${
                                isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'
                              }`}
                            >
                              {startFmt}
                            </td>
                            <td
                              className={`py-3 px-3 font-mono ${
                                isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'
                              }`}
                            >
                              {endFmt}
                            </td>
                            <td className="py-3 pl-3 text-right">
                              {row.status === 'CANCELLED' ? (
                                <span
                                  className={`px-2.5 py-1 rounded-lg font-bold text-xs ${
                                    isDark
                                      ? 'bg-[#23272F] text-[#9CA3AF]'
                                      : 'bg-[#F3EFE7] text-[#5C574F]'
                                  }`}
                                >
                                  {t('prep.beanTimer.statusCancelled')}
                                </span>
                              ) : overtime > 30 ? (
                                <span
                                  className={`px-2.5 py-1 rounded-lg border font-mono font-black text-xs ${
                                    isDark
                                      ? 'bg-[#3A1614] border-[#7F1D1D] text-[#FCA5A5]'
                                      : 'bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711]'
                                  }`}
                                >
                                  {t('prep.beanTimer.statusOvertime', {
                                    time: formatOvertimeLabel(overtime),
                                  })}
                                </span>
                              ) : (
                                <span
                                  className={`px-2.5 py-1 rounded-lg border font-bold text-xs ${
                                    isDark
                                      ? 'bg-[#122E1F] border-[#1E4D33] text-[#86EFAC]'
                                      : 'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D]'
                                  }`}
                                >
                                  {t('prep.beanTimer.statusOnTime')}
                                </span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              <div
                className={`pt-4 border-t shrink-0 ${
                  isDark ? 'border-[#2C3038]' : 'border-[#E5DED0]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setShowHistoryModal(false)}
                  className={`w-full py-3 rounded-xl font-black uppercase tracking-wider cursor-pointer ${
                    isDark
                      ? 'bg-[#F5F2EB] hover:bg-white text-[#111214]'
                      : 'bg-[#171614] hover:bg-[#2A2825] text-white'
                  }`}
                >
                  {t('prep.beanTimer.closeBtn')}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* MODAL REUTILIZABLE DE CALIBRACIÓN PARA LA PC DEL MANAGER */}
      <KitchenTimersSettingsModal
        open={showSettingsModal && canEditOnPc}
        storeIdentifier={storeId}
        storeLabel={storeLabel}
        initialPresets={presets}
        onClose={() => setShowSettingsModal(false)}
        onSaved={(nextPresets) => {
          setPresets(nextPresets)
          setSavedBanner(true)
          setTimeout(() => setSavedBanner(false), 3500)
        }}
      />
    </div>
  )
}
