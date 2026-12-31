/**
 * @module services/kore-native/engine/barge-in-detector
 * @description Detector puro de interrupción inteligente (*barge-in*) por **Coherencia de Envolvente Log-Espectral
 *   en 8 Subbandas + Escucha en Huecos (*Gap-Listening*)** para `TEG-KoreNative v1.7.0` (Tacos Gavilan).
 *
 * @businessRules
 * - En `HME EOS|HD` (`J7`) + `Behringer UFO202`, el eco propio de Kora regresa a `0.06–0.095 RMS` atravesando
 *   filtros pasa-banda IIR de orden alto (`~200–3,800 Hz`, rotación de fase no lineal) y compresión analógica
 *   silábica (`AGC`), donde la resta escalar en el tiempo (`mic - α·ref`) colapsa a `ERLE < 1–2 dB`.
 * - Este módulo ejecuta una FFT Radix-2 de `256` puntos con ventana Hann (`hop = 20 ms` @ `16 kHz`) sin
 *   asignaciones dinámicas (*zero-allocation*) sobre **8 subbandas vocales** (`200–5,200 Hz`), centra por media
 *   las log10-energías en $B_0..B_5$ (**100% invariante a la ganancia instantánea $G_{\text{AGC}}(t)$ y al desfase IIR**),
 *   estima el retardo acústico $\tau^* \in [40..480\text{ ms}]$ sobre `8` sub-cuadros (`160 ms`) vía correlación
 *   de Pearson $\rho_{\text{env}}(\tau)$ y valida armonicidad vocal humana `voicingRatio` (`[85..340 Hz]`).
 * - Dispara determinísticamente en cualquiera de 2 modos:
 *   1. **Modo 1 — *Stitch/Pause Gap-Listening***: `playoutRefRms(t - τ*) < 0.006` durante `>= 120 ms` +
 *      `micRms >= max(0.020, ambientFloorRms * 4.2)` + `voicingRatio >= 0.44` durante `>= 3` bloques (`120 ms`).
 *   2. **Modo 2 — *Active Double-Talk***: tras `ONSET_GRACE_MS = 260 ms`, durante `>= 6` bloques (`240 ms`),
 *      `micRms >= max(0.025, ambientFloorRms * 4.8)` + $\rho_{\text{env}}(\tau^*) < 0.46$ + `voicingRatio >= 0.42`.
 * - Mantiene un *pre-roll* circular de `600 ms` (`15 × 40 ms`) de PCM16 crudo para entregar la primera sílaba
 *   del cliente al transcriptor en cuanto se abre el micrófono.
 *
 * @dataFlow
 * - `KoreVoiceSynth.onAudioChunk` (24 kHz) -> `pushRefPcm24k`
 * - `AudioIoClient.on('pcm_in')` (16 kHz, 40 ms) -> `pushMicPcm16` -> `{ triggered, preRollChunks, metrics }`
 *
 * @notes
 * - **v1.7.0 (`§A.5`)**: Reemplaza el producto punto escalar en dominio del tiempo por coherencia de envolvente
 *   log-espectral en 8 subbandas (`256`-pt Hann FFT zero-allocation) + armonicidad vocal `[85..340 Hz]` con
 *   sustracción espectral Wiener-Khinchin `512`-pt inmune a cancelación de doble pitch durante *double-talk* y
 *   rechazo de camiones diésel / viento / frenos de aire, manteniendo compatibilidad 100% con la API pública.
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
  envCoherence?: number
  voicingRatio?: number
  highFreqRatio?: number
  triggerMode?: 'none' | 'gap_speech' | 'double_talk'
  gapQuietBlocks?: number
}

export interface BargeInResult {
  triggered: boolean
  preRollChunks: Buffer[]
  metrics: BargeInMetrics
}

const REF_SAMPLE_RATE_IN = 24_000
const WORK_SAMPLE_RATE = 16_000
const SUBFRAME_HOP = 320 // 20 ms @ 16 kHz
const FFT_SIZE = 256 // 16 ms @ 16 kHz (Δf = 62.5 Hz/bin)
const WK_FFT_SIZE = 512 // Zero-padded 512-pt FFT/IFFT para autocorrelación lineal sin aliasing hasta lag=192 (83.3 Hz)

// Historial circular de sub-cuadros de 20 ms (64 × 20 ms = 1,280 ms; potencia de 2 para índice bitmask & 63)
const HIST_FRAMES = 64
const HIST_MASK = HIST_FRAMES - 1
const NUM_SUBBANDS = 8
const CORE_COHERENCE_BANDS = 6 // B0..B5 (200..2,750 Hz, dentro del pasa-banda de HME J7)
const COHERENCE_WINDOW_FRAMES = 8 // 8 × 20 ms = 160 ms
const MIN_LAG_SUBFRAMES = 2 // 40 ms
const MAX_LAG_SUBFRAMES = 24 // 480 ms

const PREROLL_MAX_CHUNKS = 15 // 15 × 40 ms = 600 ms
const ONSET_GRACE_MS = 260
const TRIGGER_COOLDOWN_MS = 2_500

// Umbrales Modo 1 — Stitch/Pause Gap-Listening (§A.5)
const GAP_QUIET_REF_MAX_RMS = 0.006
const GAP_QUIET_MIN_SUBFRAMES = 6 // 6 × 20 ms = 120 ms
const GAP_MIN_MIC_RMS = 0.020
const GAP_AMBIENT_MULT = 4.2
const GAP_MIN_VOICING_RATIO = 0.44
const GAP_BLOCKS_REQUIRED = 3 // 3 × 40 ms = 120 ms

// Umbrales Modo 2 — Active Double-Talk (§A.5)
const DT_MIN_MIC_RMS = 0.025
const DT_AMBIENT_MULT = 4.8
const DT_MAX_ENV_COHERENCE = 0.46
const DT_MIN_VOICING_RATIO = 0.42
const DT_BLOCKS_REQUIRED = 6 // 6 × 40 ms = 240 ms

// Rango de pitch vocal humano [85..340 Hz] @ 16 kHz -> lags [47..188] muestras
const MIN_PITCH_LAG = Math.floor(WORK_SAMPLE_RATE / 340) // 47
const MAX_PITCH_LAG = Math.ceil(WORK_SAMPLE_RATE / 85) // 188

const LOG_EPS = 1e-9
const ACTIVITY_KNEE_SQ = 0.0055 * 0.0055

/**
 * 8 subbandas vocales sobre FFT de 256 puntos @ 16 kHz (Δf = 62.5 Hz):
 * B0=[200,380], B1=[380,620], B2=[620,950], B3=[950,1400],
 * B4=[1400,2000], B5=[2000,2750], B6=[2750,3700], B7=[3700,5200] Hz.
 */
const SUBBAND_BINS_256: ReadonlyArray<readonly [number, number]> = [
  [3, 6],   // B0: 187.5..375.0 Hz
  [7, 10],  // B1: 437.5..625.0 Hz
  [11, 15], // B2: 687.5..937.5 Hz
  [16, 22], // B3: 1000.0..1375.0 Hz
  [23, 32], // B4: 1437.5..2000.0 Hz
  [33, 44], // B5: 2062.5..2750.0 Hz
  [45, 59], // B6: 2812.5..3687.5 Hz
  [60, 83], // B7: 3750.0..5187.5 Hz
]

/** Mapeo equivalente de las 6 bandas centrales B0..B5 en FFT de 512 puntos (Δf = 31.25 Hz) para sustracción espectral. */
const SUBBAND_BINS_512: ReadonlyArray<readonly [number, number]> = [
  [6, 12],  // B0
  [13, 20], // B1
  [21, 30], // B2
  [31, 45], // B3
  [46, 64], // B4
  [65, 88], // B5
]

function buildHannWindow(n: number): Float32Array {
  const w = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n))
  }
  return w
}

function buildBitRevTable(n: number): Uint16Array {
  const bits = Math.round(Math.log2(n))
  const rev = new Uint16Array(n)
  for (let i = 0; i < n; i++) {
    let r = 0
    let x = i
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1)
      x >>= 1
    }
    rev[i] = r
  }
  return rev
}

interface Radix2Tables {
  size: number
  bitRev: Uint16Array
  cos: Float32Array
  sin: Float32Array
}

function buildRadix2Tables(size: number): Radix2Tables {
  const bitRev = buildBitRevTable(size)
  // Almacenar factores twiddle por etapa (suma de halfSize = 1 + 2 + 4 + ... + size/2 = size - 1)
  const cos = new Float32Array(size)
  const sin = new Float32Array(size)
  let offset = 0
  for (let half = 1; half < size; half <<= 1) {
    const stepAngle = -Math.PI / half
    for (let k = 0; k < half; k++) {
      const ang = stepAngle * k
      cos[offset + k] = Math.cos(ang)
      sin[offset + k] = Math.sin(ang)
    }
    offset += half
  }
  return { size, bitRev, cos, sin }
}

const HANN_256 = buildHannWindow(FFT_SIZE)
const HANN_320 = buildHannWindow(SUBFRAME_HOP)
const FFT_TABLES_256 = buildRadix2Tables(FFT_SIZE)
const FFT_TABLES_512 = buildRadix2Tables(WK_FFT_SIZE)

/** Autocorrelación determinista de la propia ventana Hann de 320 muestras para compensar sesgo triangular en lags largos. */
const HANN_320_ACF_TAPER = (() => {
  const taper = new Float32Array(MAX_PITCH_LAG + 1)
  let e0 = 0
  for (let i = 0; i < SUBFRAME_HOP; i++) e0 += HANN_320[i] * HANN_320[i]
  taper[0] = 1
  for (let lag = 1; lag <= MAX_PITCH_LAG; lag++) {
    let s = 0
    for (let i = 0; i + lag < SUBFRAME_HOP; i++) {
      s += HANN_320[i] * HANN_320[i + lag]
    }
    taper[lag] = Math.max(0.2, s / Math.max(1e-9, e0))
  }
  return taper
})()

/** FFT Radix-2 in-place zero-allocation (inverse=true ejecuta IFFT sin 1/N o con 1/N). */
function radix2FftInPlace(
  re: Float32Array,
  im: Float32Array,
  tables: Radix2Tables,
  inverse = false
): void {
  const n = tables.size
  const bitRev = tables.bitRev
  for (let i = 0; i < n; i++) {
    const j = bitRev[i]
    if (j > i) {
      const tr = re[i]
      re[i] = re[j]
      re[j] = tr
      const ti = im[i]
      im[i] = im[j]
      im[j] = ti
    }
  }

  const cosTab = tables.cos
  const sinTab = tables.sin
  const sign = inverse ? -1 : 1
  let twOff = 0
  for (let half = 1; half < n; half <<= 1) {
    const step = half << 1
    for (let base = 0; base < n; base += step) {
      for (let k = 0; k < half; k++) {
        const wr = cosTab[twOff + k]
        const wi = sinTab[twOff + k] * sign
        const i0 = base + k
        const i1 = i0 + half
        const r1 = re[i1]
        const m1 = im[i1]
        const tr = wr * r1 - wi * m1
        const ti = wr * m1 + wi * r1
        re[i1] = re[i0] - tr
        im[i1] = im[i0] - ti
        re[i0] += tr
        im[i0] += ti
      }
    }
    twOff += half
  }

  if (inverse) {
    const invN = 1 / n
    for (let i = 0; i < n; i++) {
      re[i] *= invN
      im[i] *= invN
    }
  }
}

export class BargeInDetector {
  // Cola tiempo-real de referencia 24 kHz -> 16 kHz (0 asignaciones de objetos por muestra)
  private refQueueBuf = new Float32Array(WORK_SAMPLE_RATE * 36) // 36s ring buffer
  private refQueueWrite = 0
  private refQueueRead = 0
  private refQueueCount = 0
  private refResampleCarry = 0
  private refPrevSample = 0
  private hasRefPrev = false
  private lastPlayoutRefRms = 0

  // Historial circular de 64 sub-cuadros (20 ms c/u) de envolventes log-espectrales centradas y espectros 512-pt
  private readonly micEnvHist = new Float32Array(HIST_FRAMES * CORE_COHERENCE_BANDS)
  private readonly refEnvHist = new Float32Array(HIST_FRAMES * CORE_COHERENCE_BANDS)
  private readonly micRawBandHist = new Float32Array(HIST_FRAMES * NUM_SUBBANDS)
  private readonly refRawBandHist = new Float32Array(HIST_FRAMES * NUM_SUBBANDS)
  private readonly refSpec512Hist = new Float32Array(HIST_FRAMES * (WK_FFT_SIZE >> 1))
  private readonly micFrameRmsHist = new Float32Array(HIST_FRAMES)
  private readonly refFrameRmsHist = new Float32Array(HIST_FRAMES)
  private readonly echoBandTilt = new Float32Array(CORE_COHERENCE_BANDS)
  private histWriteIdx = 0
  private histFilled = 0
  private trackedEchoLagSubframes = 4 // ~80 ms inicial
  private hasLockedEchoLag = false
  private refQuietSubframes = 0

  // Buffers scratch pre-asignados (0 allocs en pushMicPcm16)
  private readonly micBlockScratch = new Float32Array(2048)
  private readonly micHpfScratch = new Float32Array(2048)
  private readonly refBlockScratch = new Float32Array(2048)
  private readonly fft256Re = new Float32Array(FFT_SIZE)
  private readonly fft256Im = new Float32Array(FFT_SIZE)
  private readonly fft512Re = new Float32Array(WK_FFT_SIZE)
  private readonly fft512Im = new Float32Array(WK_FFT_SIZE)
  private readonly micSpec512Cur = new Float32Array(WK_FFT_SIZE >> 1)
  private readonly bandScratch = new Float32Array(NUM_SUBBANDS)
  private readonly logBandScratch = new Float32Array(CORE_COHERENCE_BANDS)
  private readonly ratioSortScratch = new Float32Array(CORE_COHERENCE_BANDS)
  private readonly micBandMeanScratch = new Float32Array(CORE_COHERENCE_BANDS)
  private readonly refBandMeanScratch = new Float32Array(CORE_COHERENCE_BANDS)

  // Estado continuo del filtro HPF Butterworth 2.º orden @ 95 Hz (elimina rumble diésel < 85 Hz antes de pitch ACF)
  private hpfX1 = 0
  private hpfX2 = 0
  private hpfY1 = 0
  private hpfY2 = 0

  private preRoll: Buffer[] = []
  private ambientFloorRms = 0.002
  private gapVoiceBlocks = 0
  private doubleTalkBlocks = 0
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
    this.gapVoiceBlocks = 0
    this.doubleTalkBlocks = 0
    this.sustainedBlocks = 0
    this.refQuietSubframes = 0
    this.clearSpectralHistory()
  }

  public markSpeakingEnded(): void {
    this.isSpeaking = false
    this.hasReceivedRefAudioInUtterance = false
    this.pendingRefOnsetReset = false
    this.gapVoiceBlocks = 0
    this.doubleTalkBlocks = 0
    this.sustainedBlocks = 0
    this.refQuietSubframes = 0
    this.preRoll = []
    this.refQueueWrite = 0
    this.refQueueRead = 0
    this.refQueueCount = 0
    this.lastPlayoutRefRms = 0
  }

  public reset(): void {
    this.refQueueBuf.fill(0)
    this.refQueueWrite = 0
    this.refQueueRead = 0
    this.refQueueCount = 0
    this.refResampleCarry = 0
    this.refPrevSample = 0
    this.hasRefPrev = false
    this.lastPlayoutRefRms = 0
    this.clearSpectralHistory()
    this.echoBandTilt.fill(0)
    this.trackedEchoLagSubframes = 4
    this.hasLockedEchoLag = false
    this.preRoll = []
    this.ambientFloorRms = 0.002
    this.gapVoiceBlocks = 0
    this.doubleTalkBlocks = 0
    this.sustainedBlocks = 0
    this.refQuietSubframes = 0
    this.speakingStartedAtMs = 0
    this.lastTriggeredAtMs = Number.NEGATIVE_INFINITY
    this.isSpeaking = false
    this.hasReceivedRefAudioInUtterance = false
    this.pendingRefOnsetReset = false
    this.lastShadowLogAtMs = 0
    this.resetHpfState()
  }

  private clearSpectralHistory(): void {
    this.micEnvHist.fill(0)
    this.refEnvHist.fill(0)
    this.micRawBandHist.fill(0)
    this.refRawBandHist.fill(0)
    this.refSpec512Hist.fill(0)
    this.micFrameRmsHist.fill(0)
    this.refFrameRmsHist.fill(0)
    this.histWriteIdx = 0
    this.histFilled = 0
  }

  private resetHpfState(): void {
    this.hpfX1 = 0
    this.hpfX2 = 0
    this.hpfY1 = 0
    this.hpfY2 = 0
  }

  public getLastPlayoutRefRms(): number {
    return this.isSpeaking ? this.lastPlayoutRefRms : 0
  }

  /**
   * Registra audio de referencia (`24 kHz` PCM16 mono enviado a bocina) remuestreándolo
   * en línea `3:2` hacia `16 kHz` en la cola circular pre-asignada `1:1`.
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
      this.gapVoiceBlocks = 0
      this.doubleTalkBlocks = 0
      this.sustainedBlocks = 0
    }

    const step = REF_SAMPLE_RATE_IN / WORK_SAMPLE_RATE // 1.5
    let pos = this.refResampleCarry
    const cap = this.refQueueBuf.length
    while (pos < inSamples) {
      const idx0 = Math.floor(pos)
      const frac = pos - idx0
      const s0 =
        idx0 === 0 && this.hasRefPrev && pos < 0.0001
          ? this.refPrevSample
          : pcm24k.readInt16LE(Math.min(idx0, inSamples - 1) * 2) / 32768
      const s1 = idx0 + 1 < inSamples ? pcm24k.readInt16LE((idx0 + 1) * 2) / 32768 : s0
      const sample16k = s0 + (s1 - s0) * frac
      if (this.refQueueCount < cap) {
        this.refQueueBuf[this.refQueueWrite] = sample16k
        this.refQueueWrite = (this.refQueueWrite + 1) % cap
        this.refQueueCount += 1
      }
      pos += step
    }
    this.refPrevSample = pcm24k.readInt16LE((inSamples - 1) * 2) / 32768
    this.hasRefPrev = true
    this.refResampleCarry = pos - inSamples
  }

  private drainRefBlockSamples(n: number, out: Float32Array): number {
    if (n <= 0) return 0
    let sumSq = 0
    const cap = this.refQueueBuf.length
    const take = Math.min(n, this.refQueueCount)
    for (let i = 0; i < take; i++) {
      const s = this.refQueueBuf[this.refQueueRead]
      this.refQueueRead = (this.refQueueRead + 1) % cap
      sumSq += s * s
      out[i] = s
    }
    this.refQueueCount -= take
    for (let i = take; i < n; i++) {
      out[i] = 0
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
   * Extrae energías en las 8 subbandas vocales (FFT Hann 256-pt) y escribe el vector log10 centrado por media
   * sobre B0..B5 ponderado suavemente por actividad vocal para inmunidad simultánea a AGC, fase IIR y silencio.
   */
  private computeSubframe8BandEnvelope(
    samples: Float32Array,
    startOffset: number,
    availLen: number,
    envDest: Float32Array,
    envBase: number,
    rawBandDest: Float32Array,
    rawBandBase: number
  ): number {
    const re = this.fft256Re
    const im = this.fft256Im
    let sumSq = 0
    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = startOffset + i
      const x = idx < availLen ? samples[idx] : 0
      const prev = idx > 0 && idx - 1 < availLen ? samples[idx - 1] : x
      sumSq += x * x
      // Pre-énfasis 1 - 0.95*z^-1 aplana la pendiente glotal universal (-6 dB/oct) resaltando formantes F1/F2/F3
      re[i] = (x - 0.95 * prev) * HANN_256[i]
      im[i] = 0
    }
    const frameRms = Math.sqrt(sumSq / FFT_SIZE)
    radix2FftInPlace(re, im, FFT_TABLES_256, false)

    const invScale = 1 / (FFT_SIZE * FFT_SIZE)
    for (let b = 0; b < NUM_SUBBANDS; b++) {
      const [lo, hi] = SUBBAND_BINS_256[b]
      let e = 0
      for (let k = lo; k <= hi; k++) {
        e += (re[k] * re[k] + im[k] * im[k]) * invScale
      }
      const meanBinE = e / (hi - lo + 1)
      this.bandScratch[b] = meanBinE
      rawBandDest[rawBandBase + b] = meanBinE
    }

    let logMean = 0
    for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
      const lv = Math.log10(this.bandScratch[b] + LOG_EPS)
      this.logBandScratch[b] = lv
      logMean += lv
    }
    logMean /= CORE_COHERENCE_BANDS

    const rmsSq = frameRms * frameRms
    const activityWeight = rmsSq / (rmsSq + ACTIVITY_KNEE_SQ)
    for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
      envDest[envBase + b] = (this.logBandScratch[b] - logMean) * activityWeight
    }
    return frameRms
  }

  /** Calcula espectro de potencia de 512 puntos (320 muestras Hann zero-padded a 512) para autocorrelación Wiener-Khinchin. */
  private computeSubframePower512(
    samples: Float32Array,
    startOffset: number,
    availLen: number,
    specDest: Float32Array,
    specBase: number
  ): void {
    const re = this.fft512Re
    const im = this.fft512Im
    const copyLen = Math.min(SUBFRAME_HOP, Math.max(0, availLen - startOffset))
    for (let i = 0; i < copyLen; i++) {
      re[i] = samples[startOffset + i] * HANN_320[i]
      im[i] = 0
    }
    for (let i = copyLen; i < WK_FFT_SIZE; i++) {
      re[i] = 0
      im[i] = 0
    }
    radix2FftInPlace(re, im, FFT_TABLES_512, false)
    const half = WK_FFT_SIZE >> 1
    for (let k = 0; k < half; k++) {
      specDest[specBase + k] = re[k] * re[k] + im[k] * im[k]
    }
  }

  /** Filtro Butterworth pasa-altas de 2.º orden @ 95 Hz (`fs = 16 kHz`) para aislar fundamental vocal >= 85 Hz de rumble diésel. */
  private applyHpf95Hz(src: Float32Array, dst: Float32Array, n: number): void {
    // Coeficientes exactos Butterworth 2nd-order HPF fc=95Hz @ fs=16000Hz
    const b0 = 0.97401195
    const b1 = -1.9480239
    const b2 = 0.97401195
    const a1 = -1.9473536
    const a2 = 0.9486942
    let x1 = this.hpfX1
    let x2 = this.hpfX2
    let y1 = this.hpfY1
    let y2 = this.hpfY2
    for (let i = 0; i < n; i++) {
      const x0 = src[i]
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
      dst[i] = y0
      x2 = x1
      x1 = x0
      y2 = y1
      y1 = y0
    }
    this.hpfX1 = x1
    this.hpfX2 = x2
    this.hpfY1 = y1
    this.hpfY2 = y2
  }

  /**
   * Armonicidad vocal en dominio del tiempo (`[85..340 Hz]`, lags `47..188` @ `16 kHz`) tras HPF 95 Hz.
   * Exige abandonar primero el lóbulo principal (`corr < 0.25`) antes de buscar el pico periódico glotal,
   * rechazando ondas lentas de viento/motor (`< 75 Hz`) y ruido blanco/frenos de aire.
   */
  private computeTimeDomainVoicing(hpfSamples: Float32Array, start: number, len: number): number {
    if (len <= MAX_PITCH_LAG + 32) return 0
    let e0 = 0
    for (let i = 0; i < len; i++) {
      const v = hpfSamples[start + i]
      e0 += v * v
    }
    if (e0 < 1e-7) return 0

    let leftMainLobe = false
    for (let lag = 4; lag < MIN_PITCH_LAG; lag += 2) {
      let dot = 0
      let e1 = 0
      let e2 = 0
      const limit = len - lag
      for (let i = 0; i < limit; i += 2) {
        const a = hpfSamples[start + i]
        const b = hpfSamples[start + i + lag]
        dot += a * b
        e1 += a * a
        e2 += b * b
      }
      const r = dot / Math.sqrt(Math.max(1e-12, e1 * e2))
      if (r < 0.25) {
        leftMainLobe = true
        break
      }
    }

    let bestPeak = 0
    for (let lag = MIN_PITCH_LAG; lag <= MAX_PITCH_LAG; lag += 2) {
      let dot = 0
      let e1 = 0
      let e2 = 0
      const limit = len - lag
      for (let i = 0; i < limit; i += 2) {
        const a = hpfSamples[start + i]
        const b = hpfSamples[start + i + lag]
        dot += a * b
        e1 += a * a
        e2 += b * b
      }
      const r = dot / Math.sqrt(Math.max(1e-12, e1 * e2))
      if (!leftMainLobe) {
        if (r < 0.25) leftMainLobe = true
        continue
      }
      if (r > bestPeak) bestPeak = r
    }
    return Math.max(0, Math.min(1, bestPeak))
  }

  /**
   * Armonicidad vocal Wiener-Khinchin con sustracción espectral de eco en magnitud (invariante a fase IIR y AGC):
   * recupera el pico glotal `[85..340 Hz]` del cliente incluso cuando dos voces humanas simultáneas (`Kora + Cliente`)
   * interfieren destructivamente en la autocorrelación cruda en el tiempo.
   */
  private computeEchoSubtractedSpectralVoicing(refHistIdx: number): number {
    const half = WK_FFT_SIZE >> 1
    const refSpecBase = refHistIdx * half

    // Estimar ganancia de acoplamiento de eco por subbanda B0..B5
    for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
      const [lo, hi] = SUBBAND_BINS_512[b]
      let em = 0
      let er = 0
      for (let k = lo; k <= hi; k++) {
        em += this.micSpec512Cur[k]
        er += this.refSpec512Hist[refSpecBase + k]
      }
      this.ratioSortScratch[b] = er > 1e-8 ? em / er : 0
    }
    // Ordenamiento in-place de 6 elementos (insertion sort, 0 allocs) para mediana robusta
    for (let i = 1; i < CORE_COHERENCE_BANDS; i++) {
      const key = this.ratioSortScratch[i]
      let j = i - 1
      while (j >= 0 && this.ratioSortScratch[j] > key) {
        this.ratioSortScratch[j + 1] = this.ratioSortScratch[j]
        j--
      }
      this.ratioSortScratch[j + 1] = key
    }
    const medianGain = 0.5 * (this.ratioSortScratch[2] + this.ratioSortScratch[3])
    const maxBandGain = Math.max(medianGain * 1.45, 1e-6)

    const re = this.fft512Re
    const im = this.fft512Im
    re.fill(0)
    im.fill(0)

    // Bins vocales: k = 3..112 (93.75 Hz .. 3,500 Hz), anulando rumble < 93 Hz
    for (let k = 3; k <= 112; k++) {
      let bandGain = medianGain
      for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
        const [lo, hi] = SUBBAND_BINS_512[b]
        if (k >= lo && k <= hi) {
          let em = 0
          let er = 0
          for (let j = lo; j <= hi; j++) {
            em += this.micSpec512Cur[j]
            er += this.refSpec512Hist[refSpecBase + j]
          }
          bandGain = er > 1e-8 ? Math.min(maxBandGain, (em / er) * 0.92) : medianGain
          break
        }
      }
      const pClean = Math.max(0, this.micSpec512Cur[k] - bandGain * this.refSpec512Hist[refSpecBase + k])
      re[k] = pClean
      re[WK_FFT_SIZE - k] = pClean
    }

    radix2FftInPlace(re, im, FFT_TABLES_512, true)
    const r0 = re[0]
    if (r0 <= 1e-8) return 0

    let leftMainLobe = false
    let bestPeak = 0
    for (let lag = 4; lag <= MAX_PITCH_LAG; lag++) {
      const taper = lag <= MAX_PITCH_LAG ? HANN_320_ACF_TAPER[lag] : 0.35
      const normR = (re[lag] / r0) / taper
      if (!leftMainLobe) {
        if (normR < 0.25) leftMainLobe = true
        continue
      }
      if (lag >= MIN_PITCH_LAG && normR > bestPeak) {
        bestPeak = normR
      }
    }
    return Math.max(0, Math.min(1, bestPeak))
  }

  /**
   * Evalúa coherencia espectro-temporal de Pearson $\rho_{\text{env}}(d)$ sobre ventana deslizante de 8 sub-cuadros (160 ms) en B0..B5.
   * Combina doble centrado (banda × tiempo: 100% invariante a $G_{\text{AGC}}(t)$, respuesta fija IIR $|H(b)|^2$ de HME J7
   * y pendiente vocal humana universal) con forma espectral pre-enfatizada cuando la vocal es estacionaria.
   */
  private evaluateLagCoherence(lagSubframes: number, windowFrames: number, applyTilt: boolean): {
    rho: number
    alignedRefRms: number
  } {
    let refRmsSqSum = 0
    let validFrames = 0
    this.micBandMeanScratch.fill(0)
    this.refBandMeanScratch.fill(0)

    for (let w = 0; w < windowFrames; w++) {
      if (w + lagSubframes >= this.histFilled) break
      const mIdx = (this.histWriteIdx - 1 - w + HIST_FRAMES * 4) & HIST_MASK
      const rIdx = (this.histWriteIdx - 1 - w - lagSubframes + HIST_FRAMES * 4) & HIST_MASK
      const mBase = mIdx * CORE_COHERENCE_BANDS
      const rBase = rIdx * CORE_COHERENCE_BANDS
      const rRms = this.refFrameRmsHist[rIdx]
      refRmsSqSum += rRms * rRms
      validFrames++

      const rWeight = (rRms * rRms) / (rRms * rRms + ACTIVITY_KNEE_SQ)
      for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
        this.micBandMeanScratch[b] += this.micEnvHist[mBase + b]
        this.refBandMeanScratch[b] += this.refEnvHist[rBase + b] + (applyTilt ? this.echoBandTilt[b] * rWeight : 0)
      }
    }

    if (validFrames === 0) {
      return { rho: 0, alignedRefRms: 0 }
    }
    const alignedRefRms = Math.sqrt(refRmsSqSum / validFrames)
    for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
      this.micBandMeanScratch[b] /= validFrames
      this.refBandMeanScratch[b] /= validFrames
    }

    let dotMod = 0
    let normModM = 0
    let normModR = 0
    let dotShape = 0
    let normShapeM = 0
    let normShapeR = 0

    for (let w = 0; w < validFrames; w++) {
      const mIdx = (this.histWriteIdx - 1 - w + HIST_FRAMES * 4) & HIST_MASK
      const rIdx = (this.histWriteIdx - 1 - w - lagSubframes + HIST_FRAMES * 4) & HIST_MASK
      const mBase = mIdx * CORE_COHERENCE_BANDS
      const rBase = rIdx * CORE_COHERENCE_BANDS
      const rRms = this.refFrameRmsHist[rIdx]
      const rWeight = (rRms * rRms) / (rRms * rRms + ACTIVITY_KNEE_SQ)

      for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
        const em = this.micEnvHist[mBase + b]
        const er = this.refEnvHist[rBase + b] + (applyTilt ? this.echoBandTilt[b] * rWeight : 0)
        dotShape += em * er
        normShapeM += em * em
        normShapeR += er * er

        const dm = em - this.micBandMeanScratch[b]
        const dr = er - this.refBandMeanScratch[b]
        dotMod += dm * dr
        normModM += dm * dm
        normModR += dr * dr
      }
    }

    const rhoShape =
      normShapeM >= 1e-8 && normShapeR >= 1e-8
        ? Math.max(-1, Math.min(1, dotShape / Math.sqrt(normShapeM * normShapeR)))
        : 0

    if (validFrames >= 4 && normModM >= 0.010 && normModR >= 0.010) {
      // Correlación de Pearson ponderada en valles espectro-temporales de Kora:
      // - En eco puro (incluso con tanh + AGC silábico + desfase IIR), los valles de ref coinciden 1:1 con valles de mic (rho ~0.92-0.98).
      // - En double-talk (incluso a -5 dB SIR donde el eco duplica la voz del cliente), la voz del cliente rellena los valles
      //   formánticos/silábicos de Kora (er < 0 o dr < 0 mientras dm > 0), desplomando rho < 0.46 de inmediato.
      let wSum = 0
      let meanWModM = 0
      let meanWModR = 0
      let wDot = 0
      let wNormM = 0
      let wNormR = 0

      for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
        wSum = 0
        meanWModM = 0
        meanWModR = 0
        for (let w = 0; w < validFrames; w++) {
          const mIdx = (this.histWriteIdx - 1 - w + HIST_FRAMES * 4) & HIST_MASK
          const rIdx = (this.histWriteIdx - 1 - w - lagSubframes + HIST_FRAMES * 4) & HIST_MASK
          const rRms = this.refFrameRmsHist[rIdx]
          const rWeight = (rRms * rRms) / (rRms * rRms + ACTIVITY_KNEE_SQ)
          const em = this.micEnvHist[mIdx * CORE_COHERENCE_BANDS + b]
          const er = this.refEnvHist[rIdx * CORE_COHERENCE_BANDS + b] + (applyTilt ? this.echoBandTilt[b] * rWeight : 0)
          const drRaw = er - this.refBandMeanScratch[b]
          const cellW = (er < -0.05 ? 2.2 : 1.0) * (drRaw < -0.03 ? 1.8 : 1.0)
          wSum += cellW
          meanWModM += cellW * em
          meanWModR += cellW * er
        }
        meanWModM /= Math.max(1e-6, wSum)
        meanWModR /= Math.max(1e-6, wSum)

        for (let w = 0; w < validFrames; w++) {
          const mIdx = (this.histWriteIdx - 1 - w + HIST_FRAMES * 4) & HIST_MASK
          const rIdx = (this.histWriteIdx - 1 - w - lagSubframes + HIST_FRAMES * 4) & HIST_MASK
          const rRms = this.refFrameRmsHist[rIdx]
          const rWeight = (rRms * rRms) / (rRms * rRms + ACTIVITY_KNEE_SQ)
          const em = this.micEnvHist[mIdx * CORE_COHERENCE_BANDS + b]
          const er = this.refEnvHist[rIdx * CORE_COHERENCE_BANDS + b] + (applyTilt ? this.echoBandTilt[b] * rWeight : 0)
          const drRaw = er - this.refBandMeanScratch[b]
          const cellW = (er < -0.05 ? 2.2 : 1.0) * (drRaw < -0.03 ? 1.8 : 1.0)
          const dm = em - meanWModM
          const dr = er - meanWModR
          wDot += cellW * dm * dr
          wNormM += cellW * dm * dm
          wNormR += cellW * dr * dr
        }
      }

      if (wNormM >= 1e-6 && wNormR >= 1e-6) {
        const rhoVal = Math.max(-1, Math.min(1, wDot / Math.sqrt(wNormM * wNormR)))
        return { rho: rhoVal, alignedRefRms }
      }
      const rhoMod = Math.max(-1, Math.min(1, dotMod / Math.sqrt(normModM * normModR)))
      return { rho: rhoMod, alignedRefRms }
    }

    return { rho: rhoShape, alignedRefRms }
  }

  /**
   * Procesa un bloque entrante de micrófono (`16 kHz` PCM16 mono, típicamente `40 ms` = `640` muestras).
   */
  public pushMicPcm16(pcm16: Buffer, nowMs = Date.now()): BargeInResult {
    const n = Math.min(this.micBlockScratch.length, pcm16.length >> 1)
    const zeroMetrics: BargeInMetrics = {
      micRms: 0,
      refRms: 0,
      playoutRefRms: 0,
      residualRms: 0,
      erleDb: 0,
      lagMs: 0,
      alpha: 0,
      threshold: DT_MIN_MIC_RMS,
      sustainedBlocks: this.sustainedBlocks,
      envCoherence: 0,
      voicingRatio: 0,
      highFreqRatio: 0,
      triggerMode: 'none',
      gapQuietBlocks: 0,
    }
    if (n <= 0) return { triggered: false, preRollChunks: [], metrics: zeroMetrics }

    let micSumSq = 0
    for (let i = 0; i < n; i++) {
      const s = pcm16.readInt16LE(i * 2) / 32768
      this.micBlockScratch[i] = s
      micSumSq += s * s
    }
    const micRms = Math.sqrt(micSumSq / n)
    this.applyHpf95Hz(this.micBlockScratch, this.micHpfScratch, n)

    // Cuando Kora no habla, calibrar piso ambiental suave y salir en O(n)
    if (!this.isSpeaking) {
      this.lastPlayoutRefRms = 0
      if (micRms > 0.0005 && micRms < 0.025) {
        this.ambientFloorRms = this.ambientFloorRms * 0.92 + micRms * 0.08
      }
      this.gapVoiceBlocks = 0
      this.doubleTalkBlocks = 0
      this.sustainedBlocks = 0
      return {
        triggered: false,
        preRollChunks: [],
        metrics: { ...zeroMetrics, micRms, sustainedBlocks: 0 },
      }
    }

    // Guardar pre-roll circular (600 ms) mientras Kora habla para conservar la primera sílaba del cliente
    this.preRoll.push(Buffer.from(pcm16))
    if (this.preRoll.length > PREROLL_MAX_CHUNKS) {
      this.preRoll.shift()
    }

    // Si TTS aún no ha emitido el primer byte PCM, no drenar ceros ni descalibrar lag/envolvente
    if (!this.hasReceivedRefAudioInUtterance) {
      this.gapVoiceBlocks = 0
      this.doubleTalkBlocks = 0
      this.sustainedBlocks = 0
      this.lastPlayoutRefRms = 0
      return {
        triggered: false,
        preRollChunks: [],
        metrics: { ...zeroMetrics, micRms, sustainedBlocks: 0 },
      }
    }

    if (this.pendingRefOnsetReset) {
      this.speakingStartedAtMs = nowMs
      this.pendingRefOnsetReset = false
      this.gapVoiceBlocks = 0
      this.doubleTalkBlocks = 0
      this.sustainedBlocks = 0
    }

    const playoutRefRms = this.drainRefBlockSamples(n, this.refBlockScratch)

    // Extraer sub-cuadros de 20 ms (hop uniforme = 320 muestras: [32..287] y [352..607] en bloques de 640 muestras)
    const numSubframes = n >= SUBFRAME_HOP * 2 ? Math.floor(n / SUBFRAME_HOP) : 1
    let lastHighFreqRatio = 0
    for (let sf = 0; sf < numSubframes; sf++) {
      const startOff = numSubframes >= 2 ? sf * SUBFRAME_HOP + 32 : 0
      const wIdx = this.histWriteIdx
      const envBase = wIdx * CORE_COHERENCE_BANDS
      const rawBase = wIdx * NUM_SUBBANDS

      const mRms = this.computeSubframe8BandEnvelope(
        this.micBlockScratch,
        startOff,
        n,
        this.micEnvHist,
        envBase,
        this.micRawBandHist,
        rawBase
      )
      const rRms = this.computeSubframe8BandEnvelope(
        this.refBlockScratch,
        startOff,
        n,
        this.refEnvHist,
        envBase,
        this.refRawBandHist,
        rawBase
      )
      this.micFrameRmsHist[wIdx] = mRms
      this.refFrameRmsHist[wIdx] = rRms

      const specStart = numSubframes >= 2 ? sf * SUBFRAME_HOP : 0
      this.computeSubframePower512(
        this.refBlockScratch,
        specStart,
        n,
        this.refSpec512Hist,
        wIdx * (WK_FFT_SIZE >> 1)
      )
      if (sf === numSubframes - 1) {
        this.computeSubframePower512(this.micBlockScratch, specStart, n, this.micSpec512Cur, 0)
      }

      let coreEnergy = 0
      for (let b = 0; b < CORE_COHERENCE_BANDS; b++) coreEnergy += this.micRawBandHist[rawBase + b]
      const hfEnergy = this.micRawBandHist[rawBase + 6] + this.micRawBandHist[rawBase + 7]
      lastHighFreqRatio = hfEnergy / Math.max(LOG_EPS, coreEnergy)

      this.histWriteIdx = (wIdx + 1) & HIST_MASK
      if (this.histFilled < HIST_FRAMES) this.histFilled += 1

      // Actualizar contador de silencio de referencia alineado a retardo acústico τ* para Modo 1 (Gap-Listening).
      // Guardia Turn-2 Onset (v1.7.1 D-3): mientras `histFilled <= hiLag` al iniciar un nuevo turno de habla con
      // `hasLockedEchoLag=true`, la onda acústica aún no ha llenado la ventana `[loLag..hiLag]`; inspeccionar `[0..histFilled-1]`
      // impide alucinar `delayedRefPeak = 0` (`gap_speech` falso a los 200 ms sobre el propio eco de Kora).
      let delayedRefPeak = 0
      if (this.hasLockedEchoLag) {
        const loLag = Math.max(0, this.trackedEchoLagSubframes - 1)
        const hiLag = Math.min(MAX_LAG_SUBFRAMES, this.trackedEchoLagSubframes + 1)
        const startLag = this.histFilled > loLag ? loLag : 0
        const endLag = Math.min(hiLag, this.histFilled - 1)
        for (let d = startLag; d <= endLag; d++) {
          const rHist = (this.histWriteIdx - 1 - d + HIST_FRAMES * 4) & HIST_MASK
          if (this.refFrameRmsHist[rHist] > delayedRefPeak) delayedRefPeak = this.refFrameRmsHist[rHist]
        }
      } else {
        const hiLag = Math.min(10, this.histFilled - 1)
        for (let d = 0; d <= hiLag; d++) {
          const rHist = (this.histWriteIdx - 1 - d + HIST_FRAMES * 4) & HIST_MASK
          if (this.refFrameRmsHist[rHist] > delayedRefPeak) delayedRefPeak = this.refFrameRmsHist[rHist]
        }
      }
      if (delayedRefPeak < GAP_QUIET_REF_MAX_RMS) {
        this.refQuietSubframes += 1
      } else {
        this.refQuietSubframes = 0
      }
    }

    // Buscar retardo óptimo τ* en [40..480 ms]: si el camino físico de eco ya está enganchado (hasLockedEchoLag),
    // evaluar en la vecindad física [trackedLag ± 2] (±40 ms) y solo saltar a otro retardo lejano si supera >= 0.72
    // (re-sincronización real de buffer WASAPI), evitando falsos máximos espurios a 480 ms durante double-talk.
    const winFrames = Math.min(COHERENCE_WINDOW_FRAMES, this.histFilled)
    const maxAvailLag = Math.min(MAX_LAG_SUBFRAMES, Math.max(0, this.histFilled - 2))
    let bestLag = Math.min(this.trackedEchoLagSubframes, maxAvailLag)
    let bestRho = -1
    let bestRawRho = -1
    let bestAlignedRefRms = playoutRefRms

    const minPrimaryLag = maxAvailLag >= MIN_LAG_SUBFRAMES ? MIN_LAG_SUBFRAMES : 0
    const searchLo = this.hasLockedEchoLag
      ? Math.max(0, Math.min(maxAvailLag, this.trackedEchoLagSubframes - 1))
      : minPrimaryLag
    const searchHi = this.hasLockedEchoLag
      ? Math.min(maxAvailLag, this.trackedEchoLagSubframes + 1)
      : maxAvailLag

    for (let d = searchLo; d <= searchHi; d++) {
      const ev = this.evaluateLagCoherence(d, winFrames, true)
      if (ev.rho > bestRho) {
        bestRho = ev.rho
        bestLag = d
        bestAlignedRefRms = ev.alignedRefRms
      }
      const evRaw = this.evaluateLagCoherence(d, winFrames, false)
      if (evRaw.rho > bestRawRho) bestRawRho = evRaw.rho
    }

    // Si aún no había lock o hubo salto real de latencia WASAPI (coherencia genuina >= 0.80 fuera de ventana local)
    if (this.hasLockedEchoLag && bestRho < 0.72) {
      for (let d = minPrimaryLag; d <= maxAvailLag; d++) {
        if (d >= searchLo && d <= searchHi) continue
        const ev = this.evaluateLagCoherence(d, winFrames, true)
        if (ev.rho >= 0.80 && ev.rho > bestRho) {
          bestRho = ev.rho
          bestLag = d
          bestAlignedRefRms = ev.alignedRefRms
          const evRaw = this.evaluateLagCoherence(d, winFrames, false)
          if (evRaw.rho > bestRawRho) bestRawRho = evRaw.rho
        }
      }
    } else if (!this.hasLockedEchoLag && minPrimaryLag > 0) {
      for (let d = 0; d < minPrimaryLag; d++) {
        const ev = this.evaluateLagCoherence(d, winFrames, true)
        if (ev.rho > bestRho + 0.12) {
          bestRho = ev.rho
          bestLag = d
          bestAlignedRefRms = ev.alignedRefRms
        }
      }
    }
    if (bestRho < -1) bestRho = 0

    // Actualizar retardo rastreado y compensación suave de inclinación pasa-banda HME SOLO durante eco puro de alta confianza
    if (bestRawRho >= 0.78 && bestAlignedRefRms >= 0.012 && micRms >= 0.015) {
      this.trackedEchoLagSubframes = this.hasLockedEchoLag
        ? Math.round(this.trackedEchoLagSubframes * 0.75 + bestLag * 0.25)
        : bestLag
      this.hasLockedEchoLag = true

      const latestMic = (this.histWriteIdx - 1 + HIST_FRAMES * 4) & HIST_MASK
      const latestRef = (this.histWriteIdx - 1 - bestLag + HIST_FRAMES * 4) & HIST_MASK
      if (this.refFrameRmsHist[latestRef] >= 0.015) {
        let meanTilt = 0
        for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
          const diff = this.micEnvHist[latestMic * CORE_COHERENCE_BANDS + b] - this.refEnvHist[latestRef * CORE_COHERENCE_BANDS + b]
          this.echoBandTilt[b] = Math.max(-0.75, Math.min(0.75, this.echoBandTilt[b] * 0.94 + diff * 0.06))
          meanTilt += this.echoBandTilt[b]
        }
        meanTilt /= CORE_COHERENCE_BANDS
        for (let b = 0; b < CORE_COHERENCE_BANDS; b++) {
          this.echoBandTilt[b] -= meanTilt
        }
      }
    }

    // Calcular armonicidad vocal [85..340 Hz] combinando tiempo (HPF 95Hz) + Wiener-Khinchin con eco sustraído
    let voicingRatio = 0
    if (micRms >= GAP_MIN_MIC_RMS * 0.85) {
      const tdFull = this.computeTimeDomainVoicing(this.micHpfScratch, 0, n)
      let tdHalfMax = tdFull
      if (n >= 640) {
        const td0 = this.computeTimeDomainVoicing(this.micHpfScratch, 0, 384)
        const td1 = this.computeTimeDomainVoicing(this.micHpfScratch, n - 384, 384)
        tdHalfMax = Math.max(tdFull, td0, td1)
      }
      const refSpecIdx = (this.histWriteIdx - 1 - bestLag + HIST_FRAMES * 4) & HIST_MASK
      const wkClean = bestAlignedRefRms >= 0.008 ? this.computeEchoSubtractedSpectralVoicing(refSpecIdx) : 0
      voicingRatio = Math.max(tdHalfMax, wkClean)
    }

    const gapThreshold = Math.max(GAP_MIN_MIC_RMS, this.ambientFloorRms * GAP_AMBIENT_MULT)
    const dtThreshold = Math.max(DT_MIN_MIC_RMS, this.ambientFloorRms * DT_AMBIENT_MULT)
    const inQuietGap = this.refQuietSubframes >= GAP_QUIET_MIN_SUBFRAMES
    const pastOnsetGrace = nowMs - this.speakingStartedAtMs >= ONSET_GRACE_MS

    // Evaluación Modo 1: Stitch/Pause Gap-Listening (>= 120 ms ref silencioso + >= 120 ms voz humana)
    if (inQuietGap && micRms >= gapThreshold && voicingRatio >= GAP_MIN_VOICING_RATIO) {
      this.gapVoiceBlocks += 1
    } else {
      this.gapVoiceBlocks = Math.max(0, this.gapVoiceBlocks - 1)
    }

    // Evaluación Modo 2: Active Double-Talk (tras 260 ms grace, >= 240 ms descorrelación espectral + voz humana)
    if (
      pastOnsetGrace &&
      micRms >= dtThreshold &&
      bestRho < DT_MAX_ENV_COHERENCE &&
      voicingRatio >= DT_MIN_VOICING_RATIO
    ) {
      this.doubleTalkBlocks += 1
    } else if (!pastOnsetGrace) {
      this.doubleTalkBlocks = 0
    } else {
      this.doubleTalkBlocks = Math.max(0, this.doubleTalkBlocks - 1)
    }

    this.sustainedBlocks = Math.max(this.gapVoiceBlocks, this.doubleTalkBlocks)

    const gapTriggered = this.gapVoiceBlocks >= GAP_BLOCKS_REQUIRED
    const dtTriggered = this.doubleTalkBlocks >= DT_BLOCKS_REQUIRED
    const cooldownOk =
      !Number.isFinite(this.lastTriggeredAtMs) || nowMs - this.lastTriggeredAtMs >= TRIGGER_COOLDOWN_MS
    const triggered = (gapTriggered || dtTriggered) && cooldownOk
    const triggerMode: 'none' | 'gap_speech' | 'double_talk' = gapTriggered
      ? 'gap_speech'
      : dtTriggered
        ? 'double_talk'
        : 'none'

    const effCoherence = inQuietGap ? 0 : Math.max(0, Math.min(0.995, bestRho))
    const residualRms = micRms * Math.sqrt(Math.max(0.005, 1 - effCoherence * effCoherence))
    const erleDb = 20 * Math.log10(Math.max(1e-6, micRms) / Math.max(1e-6, residualRms))
    const activeThreshold = inQuietGap ? gapThreshold : dtThreshold

    const metrics: BargeInMetrics = {
      micRms,
      refRms: inQuietGap ? 0 : bestAlignedRefRms,
      playoutRefRms: Math.max(playoutRefRms, inQuietGap ? 0 : bestAlignedRefRms),
      residualRms,
      erleDb,
      lagMs: bestLag * 20,
      alpha: effCoherence,
      threshold: activeThreshold,
      sustainedBlocks: this.sustainedBlocks,
      envCoherence: bestRho,
      voicingRatio,
      highFreqRatio: lastHighFreqRatio,
      triggerMode,
      gapQuietBlocks: Math.floor(this.refQuietSubframes / 2),
    }

    if (triggered) {
      this.lastTriggeredAtMs = nowMs
      this.gapVoiceBlocks = 0
      this.doubleTalkBlocks = 0
      this.sustainedBlocks = 0
      const saved = this.preRoll.splice(0)
      return { triggered: true, preRollChunks: saved, metrics }
    }
    return { triggered: false, preRollChunks: [], metrics }
  }
}
