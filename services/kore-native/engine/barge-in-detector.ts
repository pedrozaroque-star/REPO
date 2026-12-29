/**
 * @module services/kore-native/engine/barge-in-detector
 * @description Detector puro de interrupción inteligente (*barge-in* / cancelación adaptativa de eco)
 *   para `TEG-KoreNative v1.6.16` (Tacos Gavilan).
 *
 * @businessRules
 * - En `HME EOS|HD` + `Behringer UFO202`, el propio audio de Kore regresa por `J7` (`0.07–0.08 RMS`),
 *   3×–4× más fuerte que la voz normal del cliente (`0.018–0.044 RMS`). Un umbral simple de energía
 *   cortaría a Kore con su propio eco.
 * - Este módulo compara el micrófono (`16 kHz`) contra la señal exacta enviada a bocina (`24 kHz`,
 *   remuestreada `3:2` a `16 kHz`), estima el retardo acústico (`0..600 ms`), descuenta la ganancia óptima
 *   `α` del eco lineal y solo dispara cuando la energía **residual** (`mic - α·ref`) supera el piso
 *   adaptativo durante `>= 7` bloques (`~280 ms`), ignorando los primeros `350 ms` de arranque.
 * - Soporta 3 modos explícitos (`off` | `shadow` | `live`): por defecto `shadow` para medir en campo
 *   con cero falsos cortes antes de activar `live`.
 * - Mantiene un *pre-roll* circular de `600 ms` (`15 × 40 ms`) de PCM16 crudo para entregar la primera
 *   sílaba del cliente al transcriptor en cuanto se abre el micrófono.
 *
 * @dataFlow
 * - `KoreVoiceSynth.onAudioChunk` (24 kHz) -> `pushRefPcm24k`
 * - `AudioIoClient.on('pcm_in')` (16 kHz, 40 ms) -> `pushMicPcm16` -> `{ triggered, shadowCandidate, preRollChunks, metrics }`
 *
 * @notes
 * - Módulo nivel 0 del DAG: cero dependencias externas, `0` asignaciones en el bucle caliente de búsqueda.
 */

export type KoreBargeInMode = 'off' | 'shadow' | 'live'

export interface BargeInMetrics {
  micRms: number
  refRms: number
  playoutRefRms?: number
  residualRms: number
  erleDb: number
  lagMs: number
  alpha: number
  threshold: number
  sustainedBlocks: number
}

export interface BargeInResult {
  triggered: boolean
  preRollChunks: Buffer[]
  metrics: BargeInMetrics
}

const REF_SAMPLE_RATE_IN = 24_000
const WORK_SAMPLE_RATE = 16_000
const REF_BUFFER_SAMPLES = WORK_SAMPLE_RATE * 3 // 3.0 s ring buffer (48,000 floats = 192 KB)
const MAX_LAG_SAMPLES = Math.floor(WORK_SAMPLE_RATE * 0.6) // 0..600 ms search window
const COARSE_LAG_STEP = 160 // 10 ms coarse step
const FINE_LAG_STEP = 16 // 1 ms fine refinement
const PREROLL_MAX_CHUNKS = 15 // 15 × 40 ms = 600 ms
const ONSET_GRACE_MS = 350
const SUSTAINED_BLOCKS_REQUIRED = 7 // ~280 ms sustained residual speech
const TRIGGER_COOLDOWN_MS = 2_500
const MIN_MIC_RMS = 0.020
const MIN_RESIDUAL_RMS = 0.020
const MIN_QUIET_RESIDUAL_RMS = 0.018

export class BargeInDetector {
  private readonly refBuf = new Float32Array(REF_BUFFER_SAMPLES)
  private refWritePos = 0
  private refFilled = 0
  private refResampleCarry = 0
  private refPrevSample = 0
  private hasRefPrev = false
  private refPlayQueue: number[] = []
  private refPlayReadIdx = 0
  private lastPlayoutRefRms = 0

  private preRoll: Buffer[] = []
  private ambientFloorRms = 0.002
  private sustainedBlocks = 0
  private speakingStartedAtMs = 0
  private lastTriggeredAtMs = Number.NEGATIVE_INFINITY
  private isSpeaking = false
  private hasReceivedRefAudioInUtterance = false
  private pendingRefOnsetReset = false
  private lastShadowLogAtMs = 0

  public markSpeakingStarted(nowMs = Date.now()): void {
    this.isSpeaking = true
    this.hasReceivedRefAudioInUtterance = false
    this.pendingRefOnsetReset = true
    this.speakingStartedAtMs = nowMs
    this.sustainedBlocks = 0
  }

  public markSpeakingEnded(): void {
    this.isSpeaking = false
    this.hasReceivedRefAudioInUtterance = false
    this.pendingRefOnsetReset = false
    this.sustainedBlocks = 0
    this.preRoll = []
    this.refPlayQueue = []
    this.refPlayReadIdx = 0
    this.lastPlayoutRefRms = 0
  }

  public reset(): void {
    this.refBuf.fill(0)
    this.refWritePos = 0
    this.refFilled = 0
    this.refResampleCarry = 0
    this.refPrevSample = 0
    this.hasRefPrev = false
    this.refPlayQueue = []
    this.refPlayReadIdx = 0
    this.lastPlayoutRefRms = 0
    this.preRoll = []
    this.ambientFloorRms = 0.002
    this.sustainedBlocks = 0
    this.speakingStartedAtMs = 0
    this.lastTriggeredAtMs = Number.NEGATIVE_INFINITY
    this.isSpeaking = false
    this.hasReceivedRefAudioInUtterance = false
    this.pendingRefOnsetReset = false
    this.lastShadowLogAtMs = 0
  }

  public getLastPlayoutRefRms(): number {
    return this.isSpeaking ? this.lastPlayoutRefRms : 0
  }

  /**
   * Registra audio de referencia (`24 kHz` PCM16 mono enviado a bocina) remuestreándolo
   * en línea `3:2` hacia `16 kHz` en la cola de reproducción tiempo-real `1:1`.
   */
  public pushRefPcm24k(pcm24k: Buffer, nowMs?: number): void {
    const inSamples = pcm24k.length >> 1
    if (inSamples <= 0) return
    if (this.isSpeaking && !this.hasReceivedRefAudioInUtterance) {
      this.hasReceivedRefAudioInUtterance = true
      if (nowMs !== undefined && Number.isFinite(nowMs)) {
        this.speakingStartedAtMs = nowMs
        this.pendingRefOnsetReset = false
      } else {
        this.pendingRefOnsetReset = true
      }
      this.sustainedBlocks = 0
    }

    const step = REF_SAMPLE_RATE_IN / WORK_SAMPLE_RATE // 1.5
    let pos = this.refResampleCarry
    const MAX_QUEUE_SAMPLES = WORK_SAMPLE_RATE * 35 // 35s safety cap
    while (pos < inSamples) {
      const idx0 = Math.floor(pos)
      const frac = pos - idx0
      const s0 =
        idx0 === 0 && this.hasRefPrev && pos < 0.0001
          ? this.refPrevSample
          : pcm24k.readInt16LE(Math.min(idx0, inSamples - 1) * 2) / 32768
      const s1 =
        idx0 + 1 < inSamples ? pcm24k.readInt16LE((idx0 + 1) * 2) / 32768 : s0
      const sample16k = s0 + (s1 - s0) * frac
      if (this.refPlayQueue.length - this.refPlayReadIdx < MAX_QUEUE_SAMPLES) {
        this.refPlayQueue.push(sample16k)
      }
      pos += step
    }
    this.refPrevSample = pcm24k.readInt16LE((inSamples - 1) * 2) / 32768
    this.hasRefPrev = true
    this.refResampleCarry = pos - inSamples
  }

  private advanceRefPlayoutForMicBlock(n: number): number {
    if (n <= 0) return 0
    let sumSq = 0
    const avail = this.refPlayQueue.length - this.refPlayReadIdx
    const take = Math.min(n, Math.max(0, avail))
    for (let i = 0; i < take; i++) {
      const s = this.refPlayQueue[this.refPlayReadIdx++]
      sumSq += s * s
      this.refBuf[this.refWritePos] = s
      this.refWritePos = (this.refWritePos + 1) % REF_BUFFER_SAMPLES
      if (this.refFilled < REF_BUFFER_SAMPLES) this.refFilled += 1
    }
    for (let i = take; i < n; i++) {
      this.refBuf[this.refWritePos] = 0
      this.refWritePos = (this.refWritePos + 1) % REF_BUFFER_SAMPLES
      if (this.refFilled < REF_BUFFER_SAMPLES) this.refFilled += 1
    }
    if (this.refPlayReadIdx >= 8_000 && this.refPlayReadIdx * 2 >= this.refPlayQueue.length) {
      this.refPlayQueue = this.refPlayQueue.slice(this.refPlayReadIdx)
      this.refPlayReadIdx = 0
    } else if (this.refPlayReadIdx >= this.refPlayQueue.length) {
      this.refPlayQueue.length = 0
      this.refPlayReadIdx = 0
    }
    const rms = Math.sqrt(sumSq / n)
    this.lastPlayoutRefRms = rms
    return rms
  }

  public shouldLogShadow(nowMs = Date.now(), minIntervalMs = 600): boolean {
    if (nowMs - this.lastShadowLogAtMs < minIntervalMs) return false
    this.lastShadowLogAtMs = nowMs
    return true
  }

  /**
   * Procesa un bloque entrante de micrófono (`16 kHz` PCM16 mono, típicamente `40 ms` = `640` muestras).
   */
  public pushMicPcm16(pcm16: Buffer, nowMs = Date.now()): BargeInResult {
    const n = pcm16.length >> 1
    const zeroMetrics: BargeInMetrics = {
      micRms: 0,
      refRms: 0,
      residualRms: 0,
      erleDb: 0,
      lagMs: 0,
      alpha: 0,
      threshold: MIN_RESIDUAL_RMS,
      sustainedBlocks: this.sustainedBlocks,
    }
    if (n <= 0) return { triggered: false, preRollChunks: [], metrics: zeroMetrics }

    // Calcular RMS del micrófono
    let micSumSq = 0
    for (let i = 0; i < n; i++) {
      const s = pcm16.readInt16LE(i * 2) / 32768
      micSumSq += s * s
    }
    const micRms = Math.sqrt(micSumSq / n)

    // Cuando Kore no habla, calibrar piso ambiental suave y salir rápido
    if (!this.isSpeaking) {
      this.lastPlayoutRefRms = 0
      if (micRms > 0.0005 && micRms < 0.025) {
        this.ambientFloorRms = this.ambientFloorRms * 0.92 + micRms * 0.08
      }
      this.sustainedBlocks = 0
      return {
        triggered: false,
        preRollChunks: [],
        metrics: { ...zeroMetrics, micRms, playoutRefRms: 0 },
      }
    }

    // Guardar pre-roll de audio crudo mientras Kore habla para no perder la primera sílaba
    this.preRoll.push(Buffer.from(pcm16))
    if (this.preRoll.length > PREROLL_MAX_CHUNKS) {
      this.preRoll.shift()
    }

    // Si el TTS aún no entrega el primer byte (TTFA 350-1500ms), NO inyectar ceros a refBuf ni descalibrar lagMs/ERLE
    if (!this.hasReceivedRefAudioInUtterance) {
      this.sustainedBlocks = 0
      this.lastPlayoutRefRms = 0
      return {
        triggered: false,
        preRollChunks: [],
        metrics: { ...zeroMetrics, micRms, refRms: 0, playoutRefRms: 0 },
      }
    }

    if (this.pendingRefOnsetReset) {
      this.speakingStartedAtMs = nowMs
      this.pendingRefOnsetReset = false
      this.sustainedBlocks = 0
    }

    const playoutRefRms = this.advanceRefPlayoutForMicBlock(n)

    if (nowMs - this.speakingStartedAtMs < ONSET_GRACE_MS) {
      this.sustainedBlocks = 0
      return {
        triggered: false,
        preRollChunks: [],
        metrics: { ...zeroMetrics, micRms, refRms: playoutRefRms, playoutRefRms },
      }
    }

    if (micRms < MIN_MIC_RMS) {
      this.sustainedBlocks = Math.max(0, this.sustainedBlocks - 1)
      return {
        triggered: false,
        preRollChunks: [],
        metrics: { ...zeroMetrics, micRms, refRms: playoutRefRms, playoutRefRms, sustainedBlocks: this.sustainedBlocks },
      }
    }

    // Buscar el retardo acústico óptimo (0..600 ms) maximizando correlación positiva con refBuf
    const maxSearchLag = Math.min(MAX_LAG_SAMPLES, Math.max(0, this.refFilled - n))
    let bestLag = 0
    let bestAlpha = 0
    let bestResSumSq = micSumSq
    let bestRefSumSq = 0

    const evalLag = (lag: number) => {
      const start = (this.refWritePos - n - lag + REF_BUFFER_SAMPLES * 2) % REF_BUFFER_SAMPLES
      let dot = 0
      let refSq = 0
      for (let i = 0; i < n; i += 2) {
        const m = pcm16.readInt16LE(i * 2) / 32768
        const r = this.refBuf[(start + i) % REF_BUFFER_SAMPLES]
        dot += m * r
        refSq += r * r
      }
      if (refSq < 1e-6) return
      const alpha = Math.max(0, Math.min(2.0, dot / refSq))
      // Energía residual estimada (|m - α·r|^2 = |m|^2 - 2α(m·r) + α^2|r|^2)
      const estResSq = Math.max(0, micSumSq * 0.5 - 2 * alpha * dot + alpha * alpha * refSq) * 2
      if (estResSq < bestResSumSq) {
        bestResSumSq = estResSq
        bestLag = lag
        bestAlpha = alpha
        bestRefSumSq = refSq * 2
      }
    }

    if (maxSearchLag > 0) {
      for (let lag = 0; lag <= maxSearchLag; lag += COARSE_LAG_STEP) {
        evalLag(lag)
      }
      const lo = Math.max(0, bestLag - COARSE_LAG_STEP)
      const hi = Math.min(maxSearchLag, bestLag + COARSE_LAG_STEP)
      for (let lag = lo; lag <= hi; lag += FINE_LAG_STEP) {
        evalLag(lag)
      }
      // Recálculo exacto a resolución completa en el mejor retardo
      const exactStart = (this.refWritePos - n - bestLag + REF_BUFFER_SAMPLES * 2) % REF_BUFFER_SAMPLES
      let dot = 0
      let refSq = 0
      for (let i = 0; i < n; i++) {
        const m = pcm16.readInt16LE(i * 2) / 32768
        const r = this.refBuf[(exactStart + i) % REF_BUFFER_SAMPLES]
        dot += m * r
        refSq += r * r
      }
      if (refSq >= 1e-6) {
        bestAlpha = Math.max(0, Math.min(2.0, dot / refSq))
        bestResSumSq = Math.max(0, micSumSq - 2 * bestAlpha * dot + bestAlpha * bestAlpha * refSq)
        bestRefSumSq = refSq
      }
    }

    const residualRms = Math.sqrt(bestResSumSq / n)
    const refRms = Math.sqrt(bestRefSumSq / n)
    const erleDb = 20 * Math.log10(Math.max(1e-6, micRms) / Math.max(1e-6, residualRms))
    const threshold =
      refRms < 0.008
        ? Math.max(MIN_QUIET_RESIDUAL_RMS, this.ambientFloorRms * 4.5)
        : Math.max(MIN_RESIDUAL_RMS, this.ambientFloorRms * 5.0, refRms * 0.28)

    if (residualRms >= threshold && micRms >= MIN_MIC_RMS) {
      this.sustainedBlocks += 1
    } else {
      this.sustainedBlocks = Math.max(0, this.sustainedBlocks - 1)
    }

    const cooldownOk =
      !Number.isFinite(this.lastTriggeredAtMs) || nowMs - this.lastTriggeredAtMs >= TRIGGER_COOLDOWN_MS
    const triggered = this.sustainedBlocks >= SUSTAINED_BLOCKS_REQUIRED && cooldownOk
    const metrics: BargeInMetrics = {
      micRms,
      refRms,
      playoutRefRms,
      residualRms,
      erleDb,
      lagMs: Math.round((bestLag / WORK_SAMPLE_RATE) * 1000),
      alpha: bestAlpha,
      threshold,
      sustainedBlocks: this.sustainedBlocks,
    }

    if (triggered) {
      this.lastTriggeredAtMs = nowMs
      this.sustainedBlocks = 0
      const saved = this.preRoll.splice(0)
      return { triggered: true, preRollChunks: saved, metrics }
    }
    return { triggered: false, preRollChunks: [], metrics }
  }
}
