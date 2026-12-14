/**
 * @module supabase/functions/phone-live-bridge/dsp
 * @description Codificador, decodificador y remuestreador acústico con estado (stateful DSP) 100% Web-Standard
 * para el puente bidireccional Twilio Media Streams (`8 kHz G.711 μ-law`) <-> `gemini-3.8-live` (`16 kHz / 24 kHz PCM16`).
 *
 * @businessRules
 * - Mantener cero pérdidas de fricativas iniciales (`/s/` de "Super") fuera de eco mediante pre-roll acústico de 60 ms.
 * - Durante ventana de eco de Kore (`inPlaybackWindow`), exigir confirmación sostenida (>= 40 ms / 2 tramas) antes de
 *   abrir la compuerta de voz para bloquear micro-ruidos o sílabas sueltas sin sacrificar barge-in intencional.
 *
 * @notes
 * - v9 Ultra-Low-CPU (2026-11-21): ring buffer `Float32Array` pre-alocado para `preRoll` (0 asignaciones GC y 0 `Math.round`
 *   en silencio), `uint8ToBase64` vía `TextDecoder("ascii")` (~12× más rápido que `array.push` en V8) y `decodeBase64Into`
 *   in-place sin crear arrays temporales por trama de 20 ms.
 * - v13 Ultra-Low-CPU (2026-11-23): tabla `MULAW_FLOAT_TABLE` pre-escalada a [-1, 1] (elimina 8,000 mul/s en entrada) y
 *   buffer `Int16Array` reutilizable con `copyWithin` in-place + redondeo entero sin `Math.round` en `StatefulPcm24kToMulaw8k`
 *   para evitar `CPU Time exceeded` en llamadas largas.
 * - v30 Adaptive Noise-Floor Tracker (2026-12-14): rastreador lento de piso de ruido estacionario cuando `gateOpen > 3.5s`
 *   sin modulación silábica (tope `0.055`), evitando que ruido continuo de calle/campana (`RMS >= 0.021`) deje la compuerta
 *   VAD abierta indefinidamente tras la primera palabra del cliente.
 */

const MULAW_BIAS = 0x84
const MULAW_CLIP = 32635

const MULAW_DECODE_TABLE: Int16Array = (() => {
  const table = new Int16Array(256)
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff
    const sign = u & 0x80
    const exponent = (u >> 4) & 0x07
    const mantissa = u & 0x0f
    let sample = ((mantissa << 3) + MULAW_BIAS) << exponent
    sample -= MULAW_BIAS
    table[i] = sign !== 0 ? -sample : sample
  }
  return table
})()

const MULAW_FLOAT_TABLE: Float32Array = (() => {
  const t = new Float32Array(256)
  for (let i = 0; i < 256; i++) t[i] = MULAW_DECODE_TABLE[i] * (1 / 32768)
  return t
})()

function computeMulawByteFromPcm16(sampleRaw: number): number {
  let sample = sampleRaw | 0
  let sign = 0
  if (sample < 0) {
    sign = 0x80
    sample = -sample
  }
  if (sample > MULAW_CLIP) sample = MULAW_CLIP
  sample += MULAW_BIAS

  let exponent = 7
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // segmento ITU-T G.711
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f
  return ~(sign | (exponent << 4) | mantissa) & 0xff
}

// Tabla O(1) de 64 KB pre-calculada al iniciar el módulo (elimina bucles por muestra en tiempo real y ahorra ~80% de CPU)
const PCM16_TO_MULAW_TABLE: Uint8Array = (() => {
  const t = new Uint8Array(65536)
  for (let i = 0; i < 65536; i++) {
    t[i] = computeMulawByteFromPcm16(i - 32768)
  }
  return t
})()

const FIR_24K_TO_8K_TAPS = [-0.015, 0.0, 0.085, 0.24, 0.38, 0.24, 0.085, 0.0, -0.015] as const

export function encodeSamplePcm16ToMulaw(sampleRaw: number): number {
  let clamped = sampleRaw | 0
  if (clamped > 32767) clamped = 32767
  else if (clamped < -32768) clamped = -32768
  return PCM16_TO_MULAW_TABLE[clamped + 32768]
}

// Lookup ultra rápido Base64 para evitar btoa/atob + strings intermedios por cada trama de 20 ms
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_DECODE = (() => {
  const arr = new Int16Array(256).fill(-1)
  for (let i = 0; i < 64; i++) arr[B64_CHARS.charCodeAt(i)] = i
  return arr
})()

export class StatefulMulaw8kToPcm16k {
  private hasPrev = false
  private s0 = 0
  private s1 = 0
  private s2 = 0
  private hpPrevX = 0
  private hpPrevY = 0
  private noiseFloor = 0.008
  private gateOpen = false
  private gateOpenMs = 0
  private envFast = 0.008
  private envSlow = 0.008
  private modDevEma = 0
  private holdChunks = 0
  private gain = 1.0
  private readonly preRollClean: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(320),
    new Float32Array(320),
    new Float32Array(320)
  ]
  private readonly preRollLen = new Int16Array(3)
  private readonly preRollRms = new Float64Array(3)
  private preRollHead = 0
  private preRollCount = 0
  private echoAttackStreak = 0
  private pcmScratch = new Int16Array(320)
  private cleanBuf = new Float32Array(320)
  private outSilence640 = new Uint8Array(640)
  private outEmpty = new Uint8Array(0)

  reset(): void {
    this.hasPrev = false
    this.s0 = 0
    this.s1 = 0
    this.s2 = 0
    this.hpPrevX = 0
    this.hpPrevY = 0
    this.noiseFloor = 0.008
    this.gateOpen = false
    this.gateOpenMs = 0
    this.envFast = 0.008
    this.envSlow = 0.008
    this.modDevEma = 0
    this.holdChunks = 0
    this.gain = 1.0
    this.preRollHead = 0
    this.preRollCount = 0
    this.echoAttackStreak = 0
  }

  private scaleFloatSliceToPcm16(src: Float32Array, len: number, frameGain: number): Int16Array {
    if (this.pcmScratch.length < len) this.pcmScratch = new Int16Array(len)
    const dst = this.pcmScratch
    for (let i = 0; i < len; i++) {
      const amplified = src[i] * frameGain
      let shaped = amplified
      const absA = amplified < 0 ? -amplified : amplified
      if (absA > 0.85) {
        const z = (absA - 0.85) / 0.15
        const sat = 0.85 + 0.15 * (z / (1 + 0.35 * z * z))
        shaped = amplified < 0 ? -sat : sat
      }
      let val = (shaped * 32767 + (shaped >= 0 ? 0.5 : -0.5)) | 0
      if (val > 32767) val = 32767
      else if (val < -32768) val = -32768
      dst[i] = val
    }
    return dst
  }

  private upsampleAndWritePcm(fr: Int16Array, m: number, out: Uint8Array, byteOff: number): number {
    if (!this.hasPrev && m > 0) {
      this.s0 = fr[0]
      this.s1 = fr[0]
      this.s2 = fr[0]
      this.hasPrev = true
    }
    let pos = byteOff
    for (let i = 0; i < m; i++) {
      const s3 = fr[i]
      let mid = (-this.s0 + 9 * this.s1 + 9 * this.s2 - s3 + 8) >> 4
      if (mid > 32767) mid = 32767
      else if (mid < -32768) mid = -32768
      const s2v = this.s2
      out[pos] = mid & 0xff
      out[pos + 1] = (mid >> 8) & 0xff
      out[pos + 2] = s2v & 0xff
      out[pos + 3] = (s2v >> 8) & 0xff
      pos += 4
      this.s0 = this.s1
      this.s1 = this.s2
      this.s2 = s3
    }
    return pos
  }

  /**
   * Decodifica G.711 μ-law 8 kHz a PCM16 16 kHz aplicando:
   * 1) Filtro paso alto (~90 Hz) para eliminar offset DC y zumbido eléctrico de línea PSTN.
   * 2) Compuerta de ruido calibrada (cero pérdida de /s/ en "Super" y validación >= 40 ms durante eco).
   * 3) Soft AGC con cero asignaciones GC en silencio mediante ring buffer pre-alocado.
   */
  processInto(
    mulawBytes: Uint8Array,
    opts: { inPlaybackWindow?: boolean } | undefined,
    targetOut?: Uint8Array,
    targetOffset = 0
  ): { pcmBytes: Uint8Array; writtenBytes: number; speechActive: boolean; rms: number } {
    const n = mulawBytes.length
    if (n === 0) return { pcmBytes: this.outEmpty, writtenBytes: 0, speechActive: this.gateOpen, rms: 0 }

    if (this.cleanBuf.length < n) this.cleanBuf = new Float32Array(n)
    const clean8k = this.cleanBuf
    let hpX = this.hpPrevX
    let hpY = this.hpPrevY
    let sumSq = 0
    for (let i = 0; i < n; i++) {
      const x = MULAW_FLOAT_TABLE[mulawBytes[i]]
      const y = 0.93 * (hpY + x - hpX)
      hpX = x
      hpY = y
      clean8k[i] = y
      sumSq += y * y
    }
    this.hpPrevX = hpX
    this.hpPrevY = hpY
    const rawRms = Math.sqrt(sumSq / n)

    // 2. Actualizar piso de ruido:
    //    (a) En reposo (!gateOpen) fuera de eco cuando la señal es sub-umbral (< 0.055).
    //    (b) Rastreador lento anti-atasco: si gateOpen lleva > 3.5s continuos SIN modulación silábica
    //        (ruido estacionario de calle/campana/auto), elevar gradualmente noiseFloor hasta tope 0.055.
    const inEchoWindow = Boolean(opts?.inPlaybackWindow)
    const frameMs = n * 0.125 // 8 kHz -> 0.125 ms por muestra (160 muestras = 20 ms)
    if (!this.gateOpen) {
      this.gateOpenMs = 0
      this.envFast = rawRms
      this.envSlow = rawRms
      this.modDevEma = 0
      if (!inEchoWindow && rawRms < 0.055 && rawRms < this.noiseFloor * 2.05 + 0.004) {
        const sampleFloor = rawRms > 0.002 ? rawRms : 0.002
        const nextFloor = this.noiseFloor * 0.94 + sampleFloor * 0.06
        this.noiseFloor = nextFloor < 0.055 ? nextFloor : 0.055
      }
    } else if (!inEchoWindow) {
      this.gateOpenMs += frameMs
      this.envFast = this.envFast * 0.75 + rawRms * 0.25
      this.envSlow = this.envSlow * 0.96 + rawRms * 0.04
      const denom = this.envSlow > 0.001 ? this.envSlow : 0.001
      const diff = this.envFast >= this.envSlow ? this.envFast - this.envSlow : this.envSlow - this.envFast
      const relMod = diff / denom
      this.modDevEma = this.modDevEma * 0.94 + relMod * 0.06
      if (this.gateOpenMs > 3500 && this.modDevEma < 0.20 && rawRms < 0.075) {
        const clampedTarget = rawRms < 0.055 ? (rawRms > 0.002 ? rawRms : 0.002) : 0.055
        if (clampedTarget > this.noiseFloor) {
          const adapted = this.noiseFloor * 0.955 + clampedTarget * 0.045
          this.noiseFloor = adapted < 0.055 ? adapted : 0.055
        }
      }
    }

    let baseOpenThreshold = this.noiseFloor * 2.1
    if (baseOpenThreshold < 0.011) baseOpenThreshold = 0.011
    else if (baseOpenThreshold > 0.088) baseOpenThreshold = 0.088

    let openThreshold = baseOpenThreshold
    if (inEchoWindow) {
      openThreshold = this.noiseFloor * 2.8
      if (openThreshold < 0.025) openThreshold = 0.025
      else if (openThreshold > 0.105) openThreshold = 0.105
    }
    const sustainThreshold = openThreshold * 0.65

    const aboveSpeechThreshold = rawRms >= openThreshold || (this.gateOpen && rawRms >= sustainThreshold)
    let activeThisFrame = false
    if (aboveSpeechThreshold) {
      if (!this.gateOpen && inEchoWindow) {
        this.echoAttackStreak++
        if (this.echoAttackStreak >= 2) {
          this.gateOpen = true
          this.holdChunks = 4
          this.echoAttackStreak = 0
          activeThisFrame = true
        }
      } else {
        this.echoAttackStreak = 0
        this.gateOpen = true
        this.holdChunks = 4 // 4 * 20 ms = 80 ms hangover breve
        activeThisFrame = true
      }
    } else {
      this.echoAttackStreak = 0
      if (this.gateOpen && this.holdChunks > 0) {
        this.holdChunks--
        activeThisFrame = true
        if (this.holdChunks === 0) this.gateOpen = false
      } else {
        this.gateOpen = false
      }
    }

    if (!activeThisFrame) {
      const storeLen = n <= 320 ? n : 320
      const slot = this.preRollHead
      this.preRollClean[slot].set(clean8k.subarray(0, storeLen))
      this.preRollLen[slot] = storeLen
      this.preRollRms[slot] = rawRms
      this.preRollHead = (slot + 1) % 3
      if (this.preRollCount < 3) this.preRollCount++

      this.gain = this.gain * 0.88 + 0.12
      this.s0 = 0
      this.s1 = 0
      this.s2 = 0
      if (targetOut) {
        return { pcmBytes: this.outEmpty, writtenBytes: 0, speechActive: false, rms: rawRms }
      }
      const silence = n === 160 ? this.outSilence640 : new Uint8Array(n * 4)
      return { pcmBytes: silence, writtenBytes: 0, speechActive: false, rms: rawRms }
    }

    const preCount = this.preRollCount
    let preSamples = 0
    const startSlot = (this.preRollHead - preCount + 3) % 3
    for (let p = 0; p < preCount; p++) {
      preSamples += this.preRollLen[(startSlot + p) % 3]
    }
    const totalOutBytes = (preSamples + n) * 4
    const canWriteDirect = Boolean(targetOut && targetOffset + totalOutBytes <= targetOut.length)
    const out = canWriteDirect ? (targetOut as Uint8Array) : new Uint8Array(totalOutBytes)
    let byteOff = canWriteDirect ? targetOffset : 0

    for (let p = 0; p < preCount; p++) {
      const idx = (startSlot + p) % 3
      const preLen = this.preRollLen[idx]
      const preRms = this.preRollRms[idx]
      let preGain = 0.12 / (preRms > 0.025 ? preRms : 0.025)
      if (preGain > 1.6) preGain = 1.6
      else if (preGain < 1.0) preGain = 1.0
      const prePcm = this.scaleFloatSliceToPcm16(this.preRollClean[idx], preLen, preGain)
      byteOff = this.upsampleAndWritePcm(prePcm, preLen, out, byteOff)
    }
    this.preRollCount = 0
    this.preRollHead = 0

    if (aboveSpeechThreshold) {
      let targetGain = 1.0
      if (rawRms > 0.008) {
        targetGain = 0.16 / rawRms
        if (targetGain > 2.8) targetGain = 2.8
        else if (targetGain < 1.0) targetGain = 1.0
      }
      this.gain = this.gain * 0.72 + targetGain * 0.28
    } else {
      this.gain *= 0.45
    }
    const speechPcm = this.scaleFloatSliceToPcm16(clean8k, n, this.gain)
    byteOff = this.upsampleAndWritePcm(speechPcm, n, out, byteOff)

    return {
      pcmBytes: canWriteDirect ? out.subarray(targetOffset, byteOff) : out,
      writtenBytes: totalOutBytes,
      speechActive: true,
      rms: rawRms
    }
  }

  process(
    mulawBytes: Uint8Array,
    opts?: { inPlaybackWindow?: boolean }
  ): { pcmBytes: Uint8Array; speechActive: boolean; rms: number } {
    const res = this.processInto(mulawBytes, opts)
    return { pcmBytes: res.pcmBytes, speechActive: res.speechActive, rms: res.rms }
  }
}

export class StatefulPcm24kToMulaw8k {
  private carryByte: number | null = null
  private scratch: Int16Array = new Int16Array(16384)
  private bufLen = 0
  private readPos = 4
  private initialized = false
  private readonly emptyOut = new Uint8Array(0)

  reset(): void {
    this.carryByte = null
    this.bufLen = 0
    this.readPos = 4
    this.initialized = false
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.scratch.length) return
    let nextCap = this.scratch.length
    while (nextCap < needed) nextCap <<= 1
    const grown = new Int16Array(nextCap)
    if (this.bufLen > 0) grown.set(this.scratch.subarray(0, this.bufLen), 0)
    this.scratch = grown
  }

  process(pcm24kBytes: Uint8Array): Uint8Array {
    if (pcm24kBytes.length === 0) return this.emptyOut

    let bytes = pcm24kBytes
    if (this.carryByte !== null) {
      const merged = new Uint8Array(1 + bytes.length)
      merged[0] = this.carryByte
      merged.set(bytes, 1)
      bytes = merged
      this.carryByte = null
    }

    if ((bytes.length & 1) === 1) {
      this.carryByte = bytes[bytes.length - 1]
      bytes = bytes.subarray(0, bytes.length - 1)
    }

    const newSampleCount = bytes.length >> 1
    if (newSampleCount === 0) return this.emptyOut

    if (!this.initialized) {
      this.ensureCapacity(4 + newSampleCount)
      const buf = this.scratch
      const firstSample = ((bytes[0] | (bytes[1] << 8)) << 16) >> 16
      buf[0] = firstSample
      buf[1] = firstSample
      buf[2] = firstSample
      buf[3] = firstSample
      for (let i = 0, b = 0; i < newSampleCount; i++, b += 2) {
        buf[4 + i] = ((bytes[b] | (bytes[b + 1] << 8)) << 16) >> 16
      }
      this.bufLen = 4 + newSampleCount
      this.readPos = 4
      this.initialized = true
    } else {
      const prevLen = this.bufLen
      this.ensureCapacity(prevLen + newSampleCount)
      const buf = this.scratch
      for (let i = 0, b = 0; i < newSampleCount; i++, b += 2) {
        buf[prevLen + i] = ((bytes[b] | (bytes[b + 1] << 8)) << 16) >> 16
      }
      this.bufLen = prevLen + newSampleCount
    }

    const buf = this.scratch
    const maxCenter = this.bufLen - 5
    if (this.readPos > maxCenter) {
      return this.emptyOut
    }

    const outCount = Math.floor((maxCenter - this.readPos) / 3) + 1
    const outMulaw = new Uint8Array(outCount)

    let center = this.readPos
    for (let o = 0; o < outCount; o++, center += 3) {
      // Filtro FIR simétrico desenrollado (omitidos taps 0.0 en ±3) + lookup O(1) μ-law sin Math.round
      const acc =
        (buf[center - 4] + buf[center + 4]) * -0.015 +
        (buf[center - 2] + buf[center + 2]) * 0.085 +
        (buf[center - 1] + buf[center + 1]) * 0.24 +
        buf[center] * 0.38
      let rounded = acc >= 0 ? (acc + 0.5) | 0 : (acc - 0.5) | 0
      if (rounded > 32767) rounded = 32767
      else if (rounded < -32768) rounded = -32768
      outMulaw[o] = PCM16_TO_MULAW_TABLE[rounded + 32768]
    }

    const keepFrom = center > 4 ? center - 4 : 0
    const keepLen = this.bufLen - keepFrom
    if (keepFrom > 0 && keepLen > 0) {
      buf.copyWithin(0, keepFrom, this.bufLen)
    }
    this.bufLen = keepLen > 0 ? keepLen : 0
    this.readPos = center - keepFrom
    return outMulaw
  }

  flush(): Uint8Array {
    if (!this.initialized || this.bufLen <= this.readPos) {
      return this.emptyOut
    }
    const lastSample = this.scratch[this.bufLen - 1]
    const padBytes = new Uint8Array(8)
    const padView = new DataView(padBytes.buffer)
    for (let i = 0; i < 4; i++) padView.setInt16(i * 2, lastSample, true)
    const tail = this.process(padBytes)
    this.reset()
    return tail
  }
}

export function convertWavBytesToMulaw8k(wavBytes: Uint8Array): Uint8Array {
  if (wavBytes.length <= 44) return new Uint8Array(0)
  const headerView = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength)
  const isRiff =
    wavBytes[0] === 0x52 &&
    wavBytes[1] === 0x49 &&
    wavBytes[2] === 0x46 &&
    wavBytes[3] === 0x46

  if (!isRiff) {
    const resampler = new StatefulPcm24kToMulaw8k()
    const body = resampler.process(wavBytes)
    const tail = resampler.flush()
    const merged = new Uint8Array(body.length + tail.length)
    merged.set(body, 0)
    merged.set(tail, body.length)
    return merged
  }

  const sampleRate = headerView.getUint32(24, true)
  let dataOffset = 44
  let dataLength = wavBytes.length - 44
  let cursor = 12
  while (cursor + 8 <= wavBytes.length) {
    const c0 = wavBytes[cursor]
    const c1 = wavBytes[cursor + 1]
    const c2 = wavBytes[cursor + 2]
    const c3 = wavBytes[cursor + 3]
    const chunkSize = headerView.getUint32(cursor + 4, true)
    if (c0 === 0x64 && c1 === 0x61 && c2 === 0x74 && c3 === 0x61) {
      dataOffset = cursor + 8
      dataLength = Math.min(chunkSize, wavBytes.length - dataOffset)
      break
    }
    cursor += 8 + chunkSize + (chunkSize & 1)
  }

  const pcmSlice = wavBytes.subarray(dataOffset, dataOffset + dataLength)
  if (sampleRate === 8000) {
    const sampleCount = pcmSlice.length >> 1
    const view = new DataView(pcmSlice.buffer, pcmSlice.byteOffset, sampleCount * 2)
    const out = new Uint8Array(sampleCount)
    for (let i = 0; i < sampleCount; i++) {
      out[i] = encodeSamplePcm16ToMulaw(view.getInt16(i * 2, true))
    }
    return out
  }

  const resampler = new StatefulPcm24kToMulaw8k()
  const body = resampler.process(pcmSlice)
  const tail = resampler.flush()
  const merged = new Uint8Array(body.length + tail.length)
  merged.set(body, 0)
  merged.set(tail, body.length)
  return merged
}

const B64_BYTES = new Uint8Array(64)
for (let i = 0; i < 64; i++) B64_BYTES[i] = B64_CHARS.charCodeAt(i)
const B64_ASCII_DECODER = new TextDecoder('ascii')
const B64_ENCODE_SCRATCH = new Uint8Array(65536)

export function uint8ToBase64(bytes: Uint8Array, byteLen = bytes.length): string {
  const len = byteLen
  if (len === 0) return ''
  const outLen = Math.ceil(len / 3) * 4
  const buf = outLen <= B64_ENCODE_SCRATCH.length ? B64_ENCODE_SCRATCH : new Uint8Array(outLen)
  let i = 0
  let o = 0
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    buf[o++] = B64_BYTES[(n >> 18) & 63]
    buf[o++] = B64_BYTES[(n >> 12) & 63]
    buf[o++] = B64_BYTES[(n >> 6) & 63]
    buf[o++] = B64_BYTES[n & 63]
  }
  if (i < len) {
    const b0 = bytes[i]
    const b1 = i + 1 < len ? bytes[i + 1] : 0
    const n = (b0 << 16) | (b1 << 8)
    buf[o++] = B64_BYTES[(n >> 18) & 63]
    buf[o++] = B64_BYTES[(n >> 12) & 63]
    buf[o++] = i + 1 < len ? B64_BYTES[(n >> 6) & 63] : 61
    buf[o++] = 61
  }
  return B64_ASCII_DECODER.decode(buf.subarray(0, o))
}

export function decodeBase64Into(b64: string, start: number, end: number, out: Uint8Array): number {
  const sliceLen = end - start
  if (sliceLen <= 0) return 0
  let pad = 0
  if (b64.charCodeAt(end - 1) === 61) pad++
  if (sliceLen > 1 && b64.charCodeAt(end - 2) === 61) pad++
  const expectedLen = ((sliceLen * 3) >> 2) - pad
  if (expectedLen <= 0 || expectedLen > out.length) return -1
  let outIdx = 0
  for (let i = start; i < end; i += 4) {
    const c0 = B64_DECODE[b64.charCodeAt(i)]
    const c1 = i + 1 < end ? B64_DECODE[b64.charCodeAt(i + 1)] : -1
    const c2 = i + 2 < end ? B64_DECODE[b64.charCodeAt(i + 2)] : -1
    const c3 = i + 3 < end ? B64_DECODE[b64.charCodeAt(i + 3)] : -1
    if (c0 < 0 || c1 < 0) continue
    const n = (c0 << 18) | (c1 << 12) | ((c2 >= 0 ? c2 : 0) << 6) | (c3 >= 0 ? c3 : 0)
    if (outIdx < expectedLen) out[outIdx++] = (n >> 16) & 0xff
    if (c2 >= 0 && outIdx < expectedLen) out[outIdx++] = (n >> 8) & 0xff
    if (c3 >= 0 && outIdx < expectedLen) out[outIdx++] = n & 0xff
  }
  return outIdx
}

export function base64ToUint8(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const cleanLen = b64.length
  let pad = 0
  if (b64.charCodeAt(cleanLen - 1) === 61) pad++
  if (cleanLen > 1 && b64.charCodeAt(cleanLen - 2) === 61) pad++
  const outLen = ((cleanLen * 3) >> 2) - pad
  if (outLen <= 0) return new Uint8Array(0)
  const out = new Uint8Array(outLen)
  const written = decodeBase64Into(b64, 0, cleanLen, out)
  return written === outLen ? out : out.subarray(0, Math.max(0, written))
}

export const SILENCE_60MS_PCM16_GEMINI_JSON = JSON.stringify({
  realtimeInput: { audio: { data: uint8ToBase64(new Uint8Array(1920)), mimeType: 'audio/pcm;rate=16000' } }
})

export const SILENCE_100MS_PCM16_GEMINI_JSON = JSON.stringify({
  realtimeInput: { audio: { data: uint8ToBase64(new Uint8Array(3200)), mimeType: 'audio/pcm;rate=16000' } }
})
