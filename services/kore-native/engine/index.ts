/**
 * @module services/kore-native/engine/index
 * @description Orquestador principal 24/7 de **TEG-KoreNative v1.1** (Servicio Nativo de Windows sin navegador Edge).
 *   Integra:
 *   - `TegKoreAudioIO.exe` (C# .NET 8 WASAPI Behringer UFO202 + `WdlResampling` + COM3 HME J1 CTS/DSR/DCD)
 *   - `KoreNativeTranscriber` (`gemini-transcribe-live-1` + vocabulario cerrado `<=100` + VAD piso adaptativo)
 *   - `KoreOrderBrain` (Fast-Path determinista 0 ms + `gemini-3.5-flash-lite` + `lib/drive-thru-kore-order.ts`)
 *   - `KoreVoiceSynth` **por carril** (`0 ms` clips RAM/Storage + `~410 ms` streaming TTS `Kore` con rotación 7m/8t/goAway)
 *   - `KoreTabletSync` (Espejo en vivo con reconexión exponencial, heartbeat 15s, throttle 140ms, remote_control y clamps DB)
 *
 * @businessRules
 * - **Modo seguro por defecto (`--shadow-only`)**: escucha y construye tickets reales sin emitir audio a la bocina.
 * - **Modo producción (`--live`)**: atiende en vivo por Torre 1 / Torre 2 (canal L activa `TEG-DT-RelayBridge` en `<15 ms`).
 * - **Modo banco de pruebas (`--replay <file.wav>`)**: reproduce un audio real `.wav` a través del pipeline completo.
 * - **Cero Deadlock de Micrófono**: el micrófono se desmutea garantizado en `PLAYBACK_DONE`, `PLAYBACK_ABORTED`,
 *   liberación de `CTS=false`, `release_takeover`, fallo de TTS y watchdog de seguridad (`18 s`).
 * - **Cero Cierre Prematuro + `sessionEpoch`**: al confirmar la orden, espera a que la bocina termine de hablar
 *   (`PLAYBACK_DONE` con `utteranceId` coincidente) + ventana de cortesía (`2.2 s`) para escuchar `"Gracias"` o una
 *   corrección de último segundo antes de cerrar; `sessionEpoch` descarta turnos rezagados entre autos (*bumper-to-bumper*).
 *
 * @dataFlow
 * - Arranque: `node/tsx services/kore-native/engine/index.ts [--shadow-only | --live | --replay path.wav]`
 */

import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatCustomerStoreName } from '../../../lib/customer-store-names'
import type { KoreCashierInterventionMeta } from '../../../lib/drive-thru-kore-order'
import type { KoreLiveControlPayload } from '../../../lib/kore-live-broadcast'
import { AudioIoClient } from './audio-io-client'
import { KoreOrderBrain } from './order-brain'
import { KoreTabletSync } from './tablet-sync'
import { KoreNativeTranscriber } from './transcriber'
import type {
  KoreLaneNum,
  KoreNativeConfig,
  KoreNativeMode,
  PlaybackAbortedEvent,
  PlaybackDoneEvent,
  SerialSignalEvent,
} from './types'
import { buildTacosGavilanCustomVocabulary } from './vocab'
import { KoreVoiceSynth } from './voice-synth'

dns.setDefaultResultOrder('ipv4first')

const SPEAKING_WATCHDOG_MS = 18_000
const POST_CONFIRM_GRACE_MS = 2_200

function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
    if (!process.env[key]) process.env[key] = val
  }
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [KoreNative] ${msg}`)
}

function parseLaneList(raw: string): KoreLaneNum[] {
  const set = new Set<KoreLaneNum>()
  for (const token of String(raw || '1').split(',')) {
    const n = Number(token.trim())
    if (n === 2) set.add(2)
    else if (n === 1) set.add(1)
  }
  return set.size > 0 ? Array.from(set) : [1]
}

export function parseCliConfig(argv: string[]): KoreNativeConfig {
  const repoRoot = process.cwd()
  loadEnvFile(path.join(repoRoot, '.env'))
  loadEnvFile(path.join(repoRoot, 'services', 'kore-native', '.env'))
  loadEnvFile(path.join(repoRoot, '.env.local'))

  let mode: KoreNativeMode = 'shadow-only'
  let storeId = Number(process.env.KORE_STORE_ID || '6')
  let storeCode = process.env.KORE_STORE_CODE || 'LACENTRAL'
  let lanes: KoreLaneNum[] = [1]
  let ctsLanes: KoreLaneNum[] | null = null
  let deviceFilter = process.env.KORE_AUDIO_DEVICE || 'USB Audio CODEC'
  let comPort: string | null = process.env.KORE_COM_PORT || 'COM3'
  let invertCts = process.env.KORE_INVERT_CTS === '1'
  let invertDsr = process.env.KORE_INVERT_DSR === '1'
  let invertDcd = process.env.KORE_INVERT_DCD === '1'
  let fallbackDefaultAudio = false
  let broadcastToTabletInShadow = false
  let officialGreetingWavPath: string | undefined = process.env.KORE_OFFICIAL_GREETING_WAV || undefined
  let replayWavPath: string | undefined

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--live':
        mode = 'live'
        break
      case '--shadow-only':
        mode = 'shadow-only'
        break
      case '--replay':
        mode = 'replay'
        replayWavPath = argv[++i]
        break
      case '--store':
        storeId = Number(argv[++i] || '6')
        break
      case '--store-code':
        storeCode = String(argv[++i] || 'LACENTRAL')
        break
      case '--lanes':
        lanes = parseLaneList(argv[++i] || '1')
        break
      case '--cts-lanes':
        ctsLanes = parseLaneList(argv[++i] || '1,2')
        break
      case '--device':
        deviceFilter = String(argv[++i] || 'USB Audio CODEC')
        break
      case '--com':
        comPort = String(argv[++i] || 'COM3')
        break
      case '--no-com':
        comPort = null
        break
      case '--invert-cts':
        invertCts = true
        break
      case '--invert-dsr':
        invertDsr = true
        break
      case '--invert-dcd':
        invertDcd = true
        break
      case '--fallback-default':
        fallbackDefaultAudio = true
        break
      case '--broadcast-shadow':
        broadcastToTabletInShadow = true
        break
      case '--greeting-wav':
        officialGreetingWavPath = String(argv[++i] || '').trim() || undefined
        break
    }
  }

  const standaloneExe = path.join(repoRoot, 'TegKoreAudioIO.exe')
  const devExe = path.join(
    repoRoot,
    'services',
    'kore-native',
    'audio-io',
    'bin',
    'Release',
    'net8.0-windows',
    'win-x64',
    'TegKoreAudioIO.exe'
  )
  const defaultExe = fs.existsSync(standaloneExe) ? standaloneExe : devExe
  const defaultClipsDir = fs.existsSync(standaloneExe)
    ? path.join(repoRoot, 'cache', 'clips')
    : path.join(repoRoot, 'services', 'kore-native', 'cache', 'clips')

  return {
    mode,
    storeId,
    storeCode,
    lanes,
    // Por defecto el fail-safe de diadema humana (CTS) protege TODOS los carriles activos
    ctsLanes: ctsLanes ?? [...lanes],
    deviceFilter,
    comPort,
    invertCts,
    invertDsr,
    invertDcd,
    fallbackDefaultAudio,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    geminiApiKey: process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS || '').split(',')[0].trim(),
    audioIoExePath: process.env.KORE_AUDIO_IO_EXE || defaultExe,
    clipsCacheDir: process.env.KORE_CLIPS_DIR || defaultClipsDir,
    officialGreetingWavPath,
    broadcastToTabletInShadow,
    replayWavPath,
  }
}

export class KoreLaneRunner {
  public readonly transcriber: KoreNativeTranscriber
  public readonly tabletSync: KoreTabletSync
  private carPresent = false
  private sessionActive = false
  private sessionEpoch = 0
  private sessionStartedAtIso = ''
  private sessionStartedMs = 0
  private koreSpeaking = false
  private activeUtteranceId: string | null = null
  private speakingWatchdog: ReturnType<typeof setTimeout> | null = null
  private pendingClose: { epoch: number; utteranceId: string | null; outcome: 'confirmed' | 'cancelled' } | null = null
  private postConfirmGraceTimer: ReturnType<typeof setTimeout> | null = null
  private hardwareTakeover = false
  private remoteTakeover = false
  private cashierIntervention: KoreCashierInterventionMeta | null = null
  private interimText = ''
  private latenciesMs: number[] = []
  private processingQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly lane: KoreLaneNum,
    private readonly cfg: KoreNativeConfig,
    private readonly brain: KoreOrderBrain,
    private readonly voice: KoreVoiceSynth | null,
    private readonly audioIo: AudioIoClient | null
  ) {
    const vocab = buildTacosGavilanCustomVocabulary(brain.menu)
    this.transcriber = new KoreNativeTranscriber({
      apiKey: cfg.geminiApiKey,
      customVocabulary: vocab,
      onLog: log,
    })

    const customerStoreName = formatCustomerStoreName(
      { id: cfg.storeId, code: cfg.storeCode, name: brain.store?.name || cfg.storeCode },
      'es'
    )

    this.tabletSync = new KoreTabletSync({
      supabaseUrl: cfg.supabaseUrl,
      supabaseServiceKey: cfg.supabaseServiceKey,
      storeId: cfg.storeId,
      storeName: brain.store?.name || `Store #${cfg.storeId}`,
      customerStoreName,
      laneNum: lane,
      taxRatePct: brain.taxRatePct,
      taxIsEstimate: brain.taxIsEstimate,
      enabled: cfg.mode === 'live' || cfg.broadcastToTabletInShadow,
      onRemoteControl: (payload) => this.handleRemoteControl(payload),
      onLog: log,
    })

    // OBLIGATORIO: siempre escuchar 'error' en EventEmitter para evitar ERR_UNHANDLED_ERROR
    this.transcriber.on('error', (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      log(`[Lane ${this.lane}] Transcriber error (handled safely): ${msg}`)
    })

    this.transcriber.on('interim', (text: string) => {
      this.interimText = text
      // Si el cliente empieza a hablar durante la ventana de cortesía post-confirmación, cancelar cierre automático
      if (this.postConfirmGraceTimer && text.trim().length >= 3) {
        clearTimeout(this.postConfirmGraceTimer)
        this.postConfirmGraceTimer = null
        this.pendingClose = null
      }
      this.emitSnapshot()
    })

    this.transcriber.on('final', ({ text, lang, receivedAtMs }) => {
      this.interimText = ''
      if (!this.sessionActive || this.isCashierTakeoverActive()) return
      if (this.postConfirmGraceTimer) {
        clearTimeout(this.postConfirmGraceTimer)
        this.postConfirmGraceTimer = null
      }
      const turnEpoch = this.sessionEpoch
      // Proteger siempre con .catch() para que la cola jamás quede en estado rejected
      this.processingQueue = this.processingQueue
        .then(() => this.handleCustomerUtterance(text, lang, receivedAtMs, turnEpoch))
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          log(`[Lane ${this.lane}] handleCustomerUtterance failed (recovered): ${msg}`)
          this.clearSpeakingAndUnmute('utterance_error')
        })
    })
  }

  public isCashierTakeoverActive(): boolean {
    return this.hardwareTakeover || this.remoteTakeover
  }

  public getDebugState() {
    return {
      lane: this.lane,
      carPresent: this.carPresent,
      sessionActive: this.sessionActive,
      sessionEpoch: this.sessionEpoch,
      koreSpeaking: this.koreSpeaking,
      micMuted: this.transcriber.isMuted,
      cashierTakeover: this.isCashierTakeoverActive(),
      pendingClose: Boolean(this.pendingClose),
      activeUtteranceId: this.activeUtteranceId,
    }
  }

  public async init(): Promise<void> {
    await this.tabletSync.connect()
    this.emitSnapshot('idle')
  }

  private recordCashierTakeoverStart(source: 'headset_signal' | 'manual_button'): void {
    const nowIso = new Date().toISOString()
    if (!this.cashierIntervention) {
      this.cashierIntervention = {
        triggered: true,
        triggerSource: source,
        triggeredAt: nowIso,
        resumedToKoreCount: 0,
        cashierTurnCount: 1,
      }
    } else {
      this.cashierIntervention.triggered = true
      this.cashierIntervention.cashierTurnCount += 1
      if (!this.cashierIntervention.triggeredAt) this.cashierIntervention.triggeredAt = nowIso
      if (!this.cashierIntervention.triggerSource) this.cashierIntervention.triggerSource = source
    }
  }

  private recordCashierTakeoverEnd(): void {
    if (this.cashierIntervention) {
      this.cashierIntervention.resumedToKoreCount += 1
    }
  }

  private markSpeakingStarted(utteranceId: string | null): void {
    this.koreSpeaking = true
    this.activeUtteranceId = utteranceId
    this.transcriber.setMuted(true)
    if (this.speakingWatchdog) clearTimeout(this.speakingWatchdog)
    const watchEpoch = this.sessionEpoch
    this.speakingWatchdog = setTimeout(() => {
      if (this.koreSpeaking && this.sessionEpoch === watchEpoch) {
        log(`[Lane ${this.lane}] Speaking watchdog (${SPEAKING_WATCHDOG_MS}ms) fired -> forcing mic unmute`)
        this.clearSpeakingAndUnmute('watchdog')
        this.maybeScheduleDeferredClose(watchEpoch, null)
      }
    }, SPEAKING_WATCHDOG_MS)
  }

  private clearSpeakingAndUnmute(reason: string): void {
    if (this.speakingWatchdog) {
      clearTimeout(this.speakingWatchdog)
      this.speakingWatchdog = null
    }
    const wasSpeaking = this.koreSpeaking
    this.koreSpeaking = false
    this.activeUtteranceId = null
    this.transcriber.setMuted(false)
    if (wasSpeaking) {
      log(`[Lane ${this.lane}] Mic unmuted & speaking=false (${reason})`)
    }
  }

  private maybeScheduleDeferredClose(epoch: number, completedUtteranceId: string | null): void {
    const pc = this.pendingClose
    if (!pc || pc.epoch !== epoch || !this.sessionActive) return
    if (pc.utteranceId && completedUtteranceId && pc.utteranceId !== completedUtteranceId) return

    this.pendingClose = null
    if (this.postConfirmGraceTimer) clearTimeout(this.postConfirmGraceTimer)

    // Si el cliente canceló explícitamente, cerrar tras breve pausa de 400 ms;
    // si confirmó la orden, dar 2.2 s de cortesía para escuchar "Gracias" o correcciones tardías.
    const graceMs = pc.outcome === 'cancelled' ? 400 : POST_CONFIRM_GRACE_MS
    log(`[Lane ${this.lane}] Playback finished -> closing session in ${graceMs}ms unless customer speaks (${pc.outcome})`)
    this.postConfirmGraceTimer = setTimeout(() => {
      this.postConfirmGraceTimer = null
      if (this.sessionActive && this.sessionEpoch === epoch) {
        void this.finalizeSession(pc.outcome, epoch)
      }
    }, graceMs)
  }

  public handleRemoteControl(payload: KoreLiveControlPayload): void {
    if (payload.action === 'takeover') {
      const wasActive = this.isCashierTakeoverActive()
      this.remoteTakeover = true
      if (!wasActive) {
        log(`[Lane ${this.lane}] REMOTE TAKEOVER from tablet -> Silencing Kore immediately`)
        this.voice?.cancelCurrent()
        this.audioIo?.flushOut(this.lane)
        this.clearSpeakingAndUnmute('remote_takeover')
        this.recordCashierTakeoverStart('manual_button')
        this.emitSnapshot()
      }
    } else if (payload.action === 'release_takeover') {
      const wasActive = this.isCashierTakeoverActive()
      this.remoteTakeover = false
      if (wasActive && !this.isCashierTakeoverActive()) {
        log(`[Lane ${this.lane}] REMOTE RELEASE TAKEOVER -> Resuming Kore listening`)
        this.clearSpeakingAndUnmute('remote_release')
        this.recordCashierTakeoverEnd()
        this.emitSnapshot()
      }
    } else if (payload.action === 'start') {
      if (!this.sessionActive) {
        this.carPresent = true
        void this.onCarArrived()
      }
    } else if (payload.action === 'stop') {
      this.carPresent = false
      void this.onCarDeparted()
    }
  }

  public handleSerialEvent(ev: SerialSignalEvent): void {
    if (this.cfg.ctsLanes.includes(this.lane)) {
      const prevCombined = this.isCashierTakeoverActive()
      this.hardwareTakeover = ev.headsetTalkActive
      const nextCombined = this.isCashierTakeoverActive()

      if (nextCombined && !prevCombined) {
        log(`[Lane ${this.lane}] CASHIER TAKEOVER (CTS=true) -> Silencing Kore immediately`)
        this.voice?.cancelCurrent()
        this.audioIo?.flushOut(this.lane)
        // Garantizar siempre unmute limpio (evita deadlock cuando PLAYBACK_DONE no llegará por flush)
        this.clearSpeakingAndUnmute('cts_takeover')
        this.recordCashierTakeoverStart('headset_signal')
        this.emitSnapshot()
      } else if (!nextCombined && prevCombined) {
        log(`[Lane ${this.lane}] Cashier released A1 Talk (CTS=false) -> mic ready`)
        this.clearSpeakingAndUnmute('cts_released')
        this.recordCashierTakeoverEnd()
        this.emitSnapshot()
      }
    }

    const nextCar = this.lane === 1 ? Boolean(ev.car1Present) : Boolean(ev.car2Present)
    if (nextCar && !this.carPresent) {
      this.carPresent = true
      void this.onCarArrived()
    } else if (!nextCar && this.carPresent) {
      this.carPresent = false
      void this.onCarDeparted()
    }
  }

  public handlePcmIn(pcm16: Buffer): void {
    if (!this.sessionActive) return
    this.transcriber.pushPcm16(pcm16)
  }

  public handlePlaybackDone(ev: PlaybackDoneEvent): void {
    if (ev.lane !== this.lane) return
    // Si es un evento rezagado de otra utterance ya reemplazada, no desmutear la actual
    if (this.activeUtteranceId && ev.utteranceId && ev.utteranceId !== this.activeUtteranceId) {
      return
    }
    this.clearSpeakingAndUnmute(`playback_done:${ev.utteranceId}`)
    this.emitSnapshot()
    this.maybeScheduleDeferredClose(this.sessionEpoch, ev.utteranceId)
  }

  public handlePlaybackAborted(ev: PlaybackAbortedEvent): void {
    if (ev.lane !== this.lane) return
    if (this.activeUtteranceId && ev.utteranceId && ev.utteranceId !== this.activeUtteranceId) {
      return
    }
    this.clearSpeakingAndUnmute(`playback_aborted:${ev.reason}`)
    this.emitSnapshot()
  }

  public async onCarArrived(): Promise<void> {
    if (this.postConfirmGraceTimer) {
      clearTimeout(this.postConfirmGraceTimer)
      this.postConfirmGraceTimer = null
    }
    this.pendingClose = null
    const myEpoch = ++this.sessionEpoch
    log(`[Lane ${this.lane}] === CAR ARRIVED (${this.cfg.mode}, epoch=${myEpoch}) ===`)

    this.voice?.cancelCurrent()
    this.audioIo?.flushOut(this.lane)
    this.clearSpeakingAndUnmute('new_car')

    this.brain.resetForNewCar()
    this.tabletSync.bumpResetKey()
    this.sessionActive = true
    this.sessionStartedMs = Date.now()
    this.sessionStartedAtIso = new Date().toISOString()
    this.latenciesMs = []
    this.interimText = ''
    this.cashierIntervention = null

    this.emitSnapshot('connecting')
    try {
      await this.transcriber.openForCar()
    } catch (e: unknown) {
      log(`[Lane ${this.lane}] Failed opening transcriber: ${e instanceof Error ? e.message : String(e)}`)
      if (this.sessionEpoch === myEpoch) {
        this.emitSnapshot('error')
      }
      return
    }
    if (this.sessionEpoch !== myEpoch || !this.sessionActive) return
    this.emitSnapshot('live')

    if (this.cfg.mode === 'live' && this.voice && !this.isCashierTakeoverActive()) {
      this.markSpeakingStarted(null)
      this.brain.history.push({
        id: `k-greet-${Date.now()}`,
        role: 'kore',
        text: 'Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?',
        final: true,
        at: new Date().toISOString(),
        lang: 'es',
      })
      this.emitSnapshot('live')
      try {
        const sp = await this.voice.speak(this.lane, 'Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?', {
          clipKey: 'greeting',
        })
        if (this.sessionEpoch !== myEpoch) return
        if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
          this.clearSpeakingAndUnmute('greeting_no_audio_or_cancelled')
          this.emitSnapshot('live')
        } else {
          this.activeUtteranceId = sp.utteranceId
        }
      } catch (e: unknown) {
        log(`[Lane ${this.lane}] Greeting speak error: ${e instanceof Error ? e.message : String(e)}`)
        this.clearSpeakingAndUnmute('greeting_error')
        this.emitSnapshot('live')
      }
    }
  }

  private async handleCustomerUtterance(
    text: string,
    langHint: 'es' | 'en' | null,
    receivedAtMs: number,
    turnEpoch: number
  ): Promise<void> {
    if (!this.sessionActive || this.sessionEpoch !== turnEpoch || this.isCashierTakeoverActive()) return
    log(`[Lane ${this.lane}] CUSTOMER (${langHint || '?'}): "${text}"`)

    const res = await this.brain.processCustomerTurn(text, langHint)
    if (!this.sessionActive || this.sessionEpoch !== turnEpoch) return

    const latency = Date.now() - receivedAtMs
    this.latenciesMs.push(latency)
    log(
      `[Lane ${this.lane}] KORE (${res.lang}, ${res.usedFastPath ? 'FAST-PATH' : 'LLM'}, ${res.brainMs}ms, tools=[${res.toolsExecuted.join(',')}]): "${res.replyText}"`
    )
    this.emitSnapshot('live')

    let spokenUtteranceId: string | null = null
    let waitingForSpeakerDrain = false

    if (this.cfg.mode === 'live' && this.voice && !this.isCashierTakeoverActive() && res.replyText) {
      this.markSpeakingStarted(null)
      this.emitSnapshot('live')
      try {
        const sp = await this.voice.speak(this.lane, res.replyText, { clipKey: res.clipKey })
        log(`[Lane ${this.lane}] TTS ttfa=${sp.ttfaMs}ms cache=${sp.fromCache} emitted=${sp.emittedAudio} cancelled=${sp.cancelled}`)
        if (this.sessionEpoch !== turnEpoch) return
        if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
          this.clearSpeakingAndUnmute('speak_no_audio_or_cancelled')
          this.emitSnapshot('live')
        } else {
          spokenUtteranceId = sp.utteranceId
          this.activeUtteranceId = sp.utteranceId
          waitingForSpeakerDrain = true
        }
      } catch (e: unknown) {
        log(`[Lane ${this.lane}] TTS speak error: ${e instanceof Error ? e.message : String(e)}`)
        this.clearSpeakingAndUnmute('speak_error')
        this.emitSnapshot('live')
      }
    }

    if (res.shouldCloseSession && this.sessionEpoch === turnEpoch) {
      const closeOutcome = res.closeReason === 'customer_cancelled' ? 'cancelled' : 'confirmed'
      if (waitingForSpeakerDrain) {
        // NO cerrar sesión todavía: esperar a que la bocina termine de hablar (`PLAYBACK_DONE`) + cortesía
        this.pendingClose = {
          epoch: turnEpoch,
          utteranceId: spokenUtteranceId,
          outcome: closeOutcome,
        }
        log(`[Lane ${this.lane}] Deferred session close until PLAYBACK_DONE (${spokenUtteranceId})`)
      } else {
        log(`[Lane ${this.lane}] Session closing (${res.closeReason})`)
        await this.finalizeSession(closeOutcome, turnEpoch)
      }
    }
  }

  public async onCarDeparted(): Promise<void> {
    log(`[Lane ${this.lane}] === CAR DEPARTED ===`)
    if (this.postConfirmGraceTimer) {
      clearTimeout(this.postConfirmGraceTimer)
      this.postConfirmGraceTimer = null
    }
    this.pendingClose = null
    this.voice?.cancelCurrent()
    this.audioIo?.flushOut(this.lane)
    this.clearSpeakingAndUnmute('car_departed')

    if (this.sessionActive) {
      const outcome = this.brain.order.status === 'confirmed' ? 'confirmed' : 'abandoned'
      await this.finalizeSession(outcome, this.sessionEpoch)
    }
    // SIEMPRE emitir snapshot con `vehiclePresent: false` para que la tableta nunca quede congelada
    this.emitSnapshot('idle')
  }

  private async finalizeSession(outcome: 'confirmed' | 'abandoned' | 'cancelled', expectedEpoch: number): Promise<void> {
    if (!this.sessionActive || this.sessionEpoch !== expectedEpoch) return
    this.sessionActive = false
    this.sessionEpoch++ // Invalida cualquier turno/callback residual del auto saliente
    this.pendingClose = null
    if (this.postConfirmGraceTimer) {
      clearTimeout(this.postConfirmGraceTimer)
      this.postConfirmGraceTimer = null
    }
    this.clearSpeakingAndUnmute('finalize_session')

    try {
      await this.transcriber.closeForCar()
    } catch (e: unknown) {
      log(`[Lane ${this.lane}] Error closing transcriber: ${e instanceof Error ? e.message : String(e)}`)
    }
    this.emitSnapshot('ended')

    const sorted = [...this.latenciesMs].sort((a, b) => a - b)
    const avgMs = sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : null
    const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null

    if (this.brain.history.length > 0 || this.brain.order.lines.length > 0) {
      const savedId = await this.tabletSync.saveCompletedSession({
        modelTag: this.cfg.mode === 'shadow-only' ? 'kore-native-v1.1-shadow' : 'kore-native-v1.1',
        outcome,
        lang: this.brain.lang,
        startedAtIso: this.sessionStartedAtIso || new Date().toISOString(),
        endedAtIso: new Date().toISOString(),
        order: this.brain.order,
        transcript: this.brain.history,
        avgLatencyMs: avgMs,
        p95LatencyMs: p95Ms,
        cashierIntervention: this.cashierIntervention,
        shadowOnly: this.cfg.mode === 'shadow-only',
      })
      log(
        `[Lane ${this.lane}] Saved session id=${savedId ?? 'err'} outcome=${outcome} lines=${this.brain.order.lines.length} cashierInt=${Boolean(this.cashierIntervention?.triggered)} avgLat=${avgMs ?? '-'}ms`
      )
    }
  }

  private emitSnapshot(phaseOverride?: 'idle' | 'connecting' | 'live' | 'ended' | 'error'): void {
    const phase = phaseOverride ?? (this.sessionActive ? 'live' : 'idle')
    const elapsedSec = this.sessionActive ? Math.round((Date.now() - this.sessionStartedMs) / 1000) : 0
    this.tabletSync.publishSnapshot({
      phase,
      order: this.brain.order,
      transcript: this.brain.history,
      interimText: this.interimText,
      vehiclePresent: this.carPresent,
      koreSpeaking: this.koreSpeaking,
      cashierTakeoverActive: this.isCashierTakeoverActive(),
      elapsedSec,
    })
  }

  public async stop(): Promise<void> {
    if (this.sessionActive) {
      await this.finalizeSession('abandoned', this.sessionEpoch)
    }
    await this.voice?.close()
    await this.tabletSync.close()
  }
}

async function runOfflineReplay(cfg: KoreNativeConfig, brain: KoreOrderBrain): Promise<void> {
  if (!cfg.replayWavPath || !fs.existsSync(cfg.replayWavPath)) {
    throw new Error(`Replay WAV file not found: ${cfg.replayWavPath}`)
  }
  log(`=== OFFLINE REPLAY BENCHMARK: ${cfg.replayWavPath} ===`)
  const rawWav = fs.readFileSync(cfg.replayWavPath)
  let off = 12
  let dataStart = 44
  let dataLen = Math.max(0, rawWav.length - 44)
  while (off + 8 <= rawWav.length) {
    const id = rawWav.toString('ascii', off, off + 4)
    const sz = rawWav.readUInt32LE(off + 4)
    if (id === 'data') {
      dataStart = off + 8
      dataLen = Math.min(sz, Math.max(0, rawWav.length - dataStart))
      break
    }
    off += 8 + sz + (sz % 2)
  }
  const pcm = rawWav.subarray(dataStart, dataStart + dataLen)

  const vocab = buildTacosGavilanCustomVocabulary(brain.menu)
  const transcriber = new KoreNativeTranscriber({
    apiKey: cfg.geminiApiKey,
    customVocabulary: vocab,
    onLog: log,
  })
  transcriber.on('error', (err: unknown) => {
    log(`[Replay] Transcriber error: ${err instanceof Error ? err.message : String(err)}`)
  })

  const heardTurns: Array<{ text: string; lang: 'es' | 'en' | null }> = []
  transcriber.on('final', (ev) => {
    heardTurns.push({ text: ev.text, lang: ev.lang })
  })

  await transcriber.openForCar()
  const CHUNK = 1280 // 40ms @ 16kHz
  for (let p = 0; p < pcm.length; p += CHUNK) {
    transcriber.pushPcm16(pcm.subarray(p, Math.min(pcm.length, p + CHUNK)), { silenceFlushMs: 900 })
    await new Promise((r) => setTimeout(r, 14))
  }
  transcriber.flushTurn()
  await new Promise((r) => setTimeout(r, 2500))
  await transcriber.closeForCar()

  log(`Transcribed ${heardTurns.length} turn(s). Running KoreOrderBrain on each turn...`)
  brain.resetForNewCar()
  for (const [i, t] of heardTurns.entries()) {
    const res = await brain.processCustomerTurn(t.text, t.lang)
    log(`  T${i + 1} [${t.lang ?? '?'}] "${t.text}"`)
    log(`      -> (${res.usedFastPath ? 'FAST' : 'LLM'} ${res.brainMs}ms, tools=[${res.toolsExecuted.join(',')}]) "${res.replyText}"`)
  }
  log(`FINAL ORDER (${brain.order.status}, ${brain.order.lines.length} lines):`)
  for (const l of brain.order.lines) {
    log(`  - ${l.quantity}x ${l.name} ($${(l.lineTotalCents / 100).toFixed(2)}) ${l.modifiers.map((m) => m.name).join(', ')}`)
  }
}

async function main(): Promise<void> {
  process.on('unhandledRejection', (reason) => {
    log(`[GUARD] Unhandled promise rejection prevented crash: ${reason instanceof Error ? reason.message : String(reason)}`)
  })
  process.on('uncaughtException', (err) => {
    log(`[GUARD] Uncaught exception: ${err.stack || err.message}`)
  })

  const cfg = parseCliConfig(process.argv.slice(2))
  if (!cfg.supabaseUrl || !cfg.supabaseServiceKey || !cfg.geminiApiKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY or GEMINI_API_KEY')
  }

  log(
    `Starting TEG-KoreNative v1.1 | mode=${cfg.mode} | store=#${cfg.storeId} (${cfg.storeCode}) | lanes=[${cfg.lanes.join(',')}] | ctsLanes=[${cfg.ctsLanes.join(',')}]`
  )

  const brainByLane = new Map<KoreLaneNum, KoreOrderBrain>()
  for (const ln of cfg.lanes) {
    const b = new KoreOrderBrain({
      storeId: cfg.storeId,
      geminiApiKey: cfg.geminiApiKey,
      supabaseUrl: cfg.supabaseUrl,
      supabaseServiceKey: cfg.supabaseServiceKey,
      onLog: log,
    })
    await b.init()
    brainByLane.set(ln, b)
  }

  if (cfg.mode === 'replay') {
    await runOfflineReplay(cfg, brainByLane.get(cfg.lanes[0])!)
    return
  }

  const audioIo = new AudioIoClient({
    exePath: cfg.audioIoExePath,
    deviceFilter: cfg.deviceFilter,
    comPort: cfg.comPort,
    lanes: cfg.lanes,
    ctsLanes: cfg.ctsLanes,
    invertCts: cfg.invertCts,
    invertDsr: cfg.invertDsr,
    invertDcd: cfg.invertDcd,
    fallbackDefaultAudio: cfg.fallbackDefaultAudio,
    onLog: log,
  })

  // 1 instancia dedicada de KoreVoiceSynth POR CARRIL (cero cruce de audio en --lanes 1,2)
  const runners = new Map<KoreLaneNum, KoreLaneRunner>()
  for (let idx = 0; idx < cfg.lanes.length; idx++) {
    const ln = cfg.lanes[idx]
    let laneVoice: KoreVoiceSynth | null = null
    if (cfg.mode === 'live') {
      laneVoice = new KoreVoiceSynth({
        apiKey: cfg.geminiApiKey,
        cacheDir: cfg.clipsCacheDir,
        lane: ln,
        voiceName: 'Kore',
        officialGreetingWavPath: cfg.officialGreetingWavPath,
        supabaseUrl: cfg.supabaseUrl,
        supabaseServiceKey: cfg.supabaseServiceKey,
        onAudioChunk: (lane, pcm) => audioIo.sendPcmOut(lane, pcm),
        onUtteranceEnd: (lane, id) => audioIo.markUtteranceEnd(lane, id),
        onLog: log,
      })
      await laneVoice.init()
      // Solo pre-calentar faltantes una vez (los clips se comparten en cacheDir)
      if (idx === 0) {
        await laneVoice.prewarmMissingClips()
      }
    }
    const r = new KoreLaneRunner(ln, cfg, brainByLane.get(ln)!, laneVoice, audioIo)
    await r.init()
    runners.set(ln, r)
  }

  audioIo.on('pcm_in', (lane: KoreLaneNum, pcm: Buffer) => {
    runners.get(lane)?.handlePcmIn(pcm)
  })
  audioIo.on('serial', (ev: SerialSignalEvent) => {
    for (const r of runners.values()) r.handleSerialEvent(ev)
  })
  audioIo.on('playback_done', (ev: PlaybackDoneEvent) => {
    runners.get(ev.lane)?.handlePlaybackDone(ev)
  })
  audioIo.on('playback_aborted', (ev: PlaybackAbortedEvent) => {
    runners.get(ev.lane)?.handlePlaybackAborted(ev)
  })

  audioIo.start()

  const shutdown = async () => {
    log('Shutting down TEG-KoreNative v1.1 cleanly...')
    audioIo.stop()
    for (const r of runners.values()) await r.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

// Solo ejecutar main() cuando se invoca directamente como CLI (soporta tsx ESM y bundle CJS)
const isDirectEntry = (() => {
  if (process.env.KORE_FORCE_MAIN === '1') return true
  if (typeof process.argv[1] !== 'string') return false
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
    }
  } catch {
    // fallback para bundle CJS
  }
  return true
})()

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[KoreNative] FATAL:', err)
    process.exit(1)
  })
}
