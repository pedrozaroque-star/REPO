/**
 * @module services/kore-native/engine/audio-io-client
 * @description Cliente Node.js 24/7 v1.2 que gestiona el proceso nativo C# `TegKoreAudioIO.exe`
 *   (WASAPI Behringer UFO202 + `NAudio.Dsp.WdlResampler` + monitor hardware COM3 RS-232)
 *   mediante protocolo binario framed con Magic Bytes `0x54 0x47` (`'TG'`).
 *
 * @businessRules
 * - **Resincronización segura (`0x54 0x47`)**: cabecera fija de 8 bytes `[0x54][0x47][type][lane][len:4B LE]`,
 *   validación estricta de `type` (`0x01..0x05`) y `lane` (`0..2`) con re-alineación automática ante cualquier ruido.
 * - **Cierre ordenado y cero zombis**: `start()` idempotente, generación `spawnGen` para eventos de hijos previos,
 *   `stop()` envía `flushOut(0)` + `stdin.end()` y da `400 ms` de cierre limpio antes de `kill()`, y `proc.on('error')`
 *   (ej. `ENOENT`) también programa reconexión con backoff.
 * - **Watchdog de `STATUS` (`4 s` / `8 s`) + backpressure en `stdin`**: si `TegKoreAudioIO.exe` deja de emitir
 *   `STATUS`, envía `PING` a los `4 s` y reinicia el hijo si sigue mudo a los `8 s`; si `stdin.writableLength > 512 KB`,
 *   descarta solo `CMD_PCM_OUT` sin tirar nunca `FLUSH_OUT` ni `UTTERANCE_END`.
 * - **`StringDecoder('utf8')` + line buffer en `stderr`**: nunca corta caracteres multibyte UTF-8 entre chunks.
 *
 * @dataFlow
 * - `TegKoreAudioIO.exe` (stdout) -> `pcm_in` (16 kHz mono 40 ms), `serial` (`CTS/DSR/DCD`), `status`,
 *   `playback_done` (`0x04`), `playback_aborted` (`0x05`).
 * - `AudioIoClient` (stdin) -> `sendPcmOut(lane, pcm24k): boolean`, `flushOut(lane)`, `markUtteranceEnd(lane, id)`.
 *
 * @notes
 * - **v1.7.0 (`§A.1` & Contract `AB-1`)**: `sendPcmOut` devuelve `boolean` (`true` si escribió en `stdin`, `false` si
 *   se descartó por ausencia de hijo o *backpressure* `> 512 KB`), contabiliza `droppedPcmBytesByLane` con alerta
 *   regulada, y `markUtteranceEnd` emite `'playback_aborted'` sintético en `process.nextTick` cuando `child === null`
 *   o el `100%` del PCM del enunciado fue descartado por *backpressure*, eliminando bloqueos de micrófono mudo.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import type {
  AudioIoStatus,
  KoreLaneNum,
  PlaybackAbortedEvent,
  PlaybackDoneEvent,
  SerialSignalEvent,
} from './types'

const MAGIC_0 = 0x54 // 'T'
const MAGIC_1 = 0x47 // 'G'

const MSG_PCM_IN = 0x01
const MSG_SERIAL_EVENT = 0x02
const MSG_STATUS = 0x03
const MSG_PLAYBACK_DONE = 0x04
const MSG_PLAYBACK_ABORTED = 0x05

const CMD_PCM_OUT = 0x10
const CMD_FLUSH_OUT = 0x11
const CMD_UTTERANCE_END = 0x12
const CMD_PING = 0x13

const MAX_STDIN_BACKPRESSURE_BYTES = 512 * 1024
const STATUS_WATCHDOG_PING_MS = 4_000
const STATUS_WATCHDOG_KILL_MS = 8_000
const GRACEFUL_KILL_DELAY_MS = 400

export interface AudioIoClientOptions {
  exePath: string
  deviceFilter: string
  comPort: string | null
  lanes: KoreLaneNum[]
  ctsLanes?: KoreLaneNum[]
  invertCts?: boolean
  invertDsr?: boolean
  invertDcd?: boolean
  fallbackDefaultAudio?: boolean
  noAudio?: boolean
  onLog?: (line: string) => void
}

export class AudioIoClient extends EventEmitter {
  private child: ChildProcess | null = null
  private started = false
  private stopped = true
  private spawnGen = 0
  private rxBuf: Buffer = Buffer.alloc(0)
  private stderrDecoder = new StringDecoder('utf8')
  private stderrCarry = ''
  private restartAttempt = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private statusWatchdogTimer: ReturnType<typeof setInterval> | null = null
  private lastStatusAtMs = 0
  private pingedStaleStatus = false
  private droppedPcmBytesByLane: Record<number, number> = { 1: 0, 2: 0 }
  private writtenPcmBytesInUttByLane: Record<number, number> = { 1: 0, 2: 0 }
  private droppedPcmBytesInUttByLane: Record<number, number> = { 1: 0, 2: 0 }
  private lastBackpressureLogAtMs = 0
  public lastStatus: AudioIoStatus | null = null
  public lastSerial: SerialSignalEvent | null = null

  constructor(private readonly opts: AudioIoClientOptions) {
    super()
  }

  /** Idempotente: evita lanzar procesos `TegKoreAudioIO.exe` duplicados si ya está en ejecución. */
  public start(): void {
    if (this.started && !this.stopped) return
    this.started = true
    this.stopped = false
    this.spawnChild()
    this.startStatusWatchdog()
  }

  public stop(): void {
    this.stopped = true
    this.started = false
    this.spawnGen++
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.statusWatchdogTimer) {
      clearInterval(this.statusWatchdogTimer)
      this.statusWatchdogTimer = null
    }
    const proc = this.child
    this.child = null
    this.writtenPcmBytesInUttByLane[1] = 0
    this.writtenPcmBytesInUttByLane[2] = 0
    this.droppedPcmBytesInUttByLane[1] = 0
    this.droppedPcmBytesInUttByLane[2] = 0
    if (proc) {
      try {
        this.writeFrameTo(proc, CMD_FLUSH_OUT, 0, Buffer.alloc(0))
      } catch {
        // noop
      }
      try {
        proc.stdin?.end()
      } catch {
        // noop
      }
      // Dar 400 ms de cierre ordenado (para que C# cierre COM3 y WASAPI limpio) antes de kill forzado
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && !proc.killed) proc.kill()
        } catch {
          // noop
        }
      }, GRACEFUL_KILL_DELAY_MS)
      killTimer.unref()
      proc.once('exit', () => clearTimeout(killTimer))
    }
  }

  public getDroppedPcmBytes(lane: KoreLaneNum): number {
    return this.droppedPcmBytesByLane[lane] || 0
  }

  public sendPcmOut(lane: KoreLaneNum, pcm24kMono: Buffer): boolean {
    if (!pcm24kMono || pcm24kMono.length === 0) return false
    if (!this.child) {
      this.droppedPcmBytesByLane[lane] = (this.droppedPcmBytesByLane[lane] || 0) + pcm24kMono.length
      this.droppedPcmBytesInUttByLane[lane] = (this.droppedPcmBytesInUttByLane[lane] || 0) + pcm24kMono.length
      return false
    }
    const stdin = this.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableEnded) {
      this.droppedPcmBytesByLane[lane] = (this.droppedPcmBytesByLane[lane] || 0) + pcm24kMono.length
      this.droppedPcmBytesInUttByLane[lane] = (this.droppedPcmBytesInUttByLane[lane] || 0) + pcm24kMono.length
      return false
    }
    if (stdin.writableLength > MAX_STDIN_BACKPRESSURE_BYTES) {
      // Backpressure protector: descartar solo PCM_OUT, nunca FLUSH ni UTTERANCE_END
      this.droppedPcmBytesByLane[lane] = (this.droppedPcmBytesByLane[lane] || 0) + pcm24kMono.length
      this.droppedPcmBytesInUttByLane[lane] = (this.droppedPcmBytesInUttByLane[lane] || 0) + pcm24kMono.length
      const now = Date.now()
      if (now - this.lastBackpressureLogAtMs >= 2_000) {
        this.lastBackpressureLogAtMs = now
        this.opts.onLog?.(
          `AudioIO stdin backpressure (${stdin.writableLength}B > ${MAX_STDIN_BACKPRESSURE_BYTES}B) on lane ${lane} -> dropped ${pcm24kMono.length}B (totalDropped=${this.droppedPcmBytesByLane[lane]}B)`
        )
      }
      return false
    }
    const ok = this.writeFrameTo(this.child, CMD_PCM_OUT, lane, pcm24kMono)
    if (ok) {
      this.writtenPcmBytesInUttByLane[lane] = (this.writtenPcmBytesInUttByLane[lane] || 0) + pcm24kMono.length
      return true
    }
    this.droppedPcmBytesByLane[lane] = (this.droppedPcmBytesByLane[lane] || 0) + pcm24kMono.length
    this.droppedPcmBytesInUttByLane[lane] = (this.droppedPcmBytesInUttByLane[lane] || 0) + pcm24kMono.length
    return false
  }

  public flushOut(lane: 0 | KoreLaneNum): void {
    if (lane === 0 || lane === 1) {
      this.writtenPcmBytesInUttByLane[1] = 0
      this.droppedPcmBytesInUttByLane[1] = 0
    }
    if (lane === 0 || lane === 2) {
      this.writtenPcmBytesInUttByLane[2] = 0
      this.droppedPcmBytesInUttByLane[2] = 0
    }
    if (!this.child) return
    this.writeFrameTo(this.child, CMD_FLUSH_OUT, lane, Buffer.alloc(0))
  }

  public markUtteranceEnd(lane: KoreLaneNum, utteranceId: string): void {
    const writtenBytes = this.writtenPcmBytesInUttByLane[lane] || 0
    const droppedBytes = this.droppedPcmBytesInUttByLane[lane] || 0
    this.writtenPcmBytesInUttByLane[lane] = 0
    this.droppedPcmBytesInUttByLane[lane] = 0

    const allPcmDropped = writtenBytes === 0 && droppedBytes > 0
    const stdin = this.child?.stdin
    const childWritable = Boolean(this.child && stdin && !stdin.destroyed && stdin.writable && !stdin.writableEnded)

    if (!childWritable || allPcmDropped) {
      if (allPcmDropped) {
        this.opts.onLog?.(
          `AudioIO markUtteranceEnd(${utteranceId}) on lane ${lane}: 100% PCM dropped (${droppedBytes}B) -> emitting synthetic playback_aborted`
        )
      }
      process.nextTick(() => {
        const abortEv: PlaybackAbortedEvent = {
          lane,
          utteranceId,
          reason: 'flush',
          playedMs: 0,
          tsMs: Date.now(),
        }
        this.emit('playback_aborted', abortEv)
      })
      return
    }

    const ok = this.writeFrameTo(this.child!, CMD_UTTERANCE_END, lane, Buffer.from(utteranceId, 'utf8'))
    if (!ok) {
      process.nextTick(() => {
        const abortEv: PlaybackAbortedEvent = {
          lane,
          utteranceId,
          reason: 'flush',
          playedMs: 0,
          tsMs: Date.now(),
        }
        this.emit('playback_aborted', abortEv)
      })
    }
  }

  public ping(): void {
    if (!this.child) return
    this.writeFrameTo(this.child, CMD_PING, 0, Buffer.alloc(0))
  }

  private writeFrameTo(proc: ChildProcess, cmd: number, lane: number, payload: Buffer): boolean {
    const stdin = proc.stdin
    if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableEnded) return false
    const hdr = Buffer.allocUnsafe(8)
    hdr[0] = MAGIC_0
    hdr[1] = MAGIC_1
    hdr[2] = cmd
    hdr[3] = lane
    hdr.writeUInt32LE(payload.length, 4)
    try {
      stdin.write(payload.length > 0 ? Buffer.concat([hdr, payload]) : hdr, (err) => {
        if (err) {
          this.opts.onLog?.(`AudioIO stdin write error (ignored safely): ${err.message}`)
        }
      })
      return true
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLog?.(`AudioIO stdin sync write error (ignored safely): ${msg}`)
      return false
    }
  }

  public buildSpawnArgs(): string[] {
    const args: string[] = [
      '--device',
      this.opts.deviceFilter,
      '--lanes',
      this.opts.lanes.join(','),
    ]
    if (this.opts.ctsLanes && this.opts.ctsLanes.length > 0) {
      args.push('--cts-lanes', this.opts.ctsLanes.join(','))
    }
    if (this.opts.comPort) {
      args.push('--com', this.opts.comPort)
    } else {
      args.push('--no-com')
    }
    if (this.opts.invertCts) args.push('--invert-cts')
    if (this.opts.invertDsr) args.push('--invert-dsr')
    if (this.opts.invertDcd) args.push('--invert-dcd')
    if (this.opts.fallbackDefaultAudio) args.push('--fallback-default')
    if (this.opts.noAudio) args.push('--no-audio')
    return args
  }

  private startStatusWatchdog(): void {
    if (this.statusWatchdogTimer) clearInterval(this.statusWatchdogTimer)
    this.statusWatchdogTimer = setInterval(() => {
      if (this.stopped || !this.child) return
      const silenceMs = Date.now() - this.lastStatusAtMs
      if (silenceMs >= STATUS_WATCHDOG_KILL_MS) {
        this.opts.onLog?.(`AudioIO STATUS watchdog (${silenceMs}ms silent) -> restarting hung child`)
        const stale = this.child
        try {
          stale.kill()
        } catch {
          // noop
        }
      } else if (silenceMs >= STATUS_WATCHDOG_PING_MS && !this.pingedStaleStatus) {
        this.pingedStaleStatus = true
        this.ping()
      }
    }, 2_000)
  }

  private scheduleRestart(gen: number): void {
    if (this.stopped || gen !== this.spawnGen || this.restartTimer) return
    const delayMs = Math.min(5000, 1000 * Math.pow(1.6, this.restartAttempt++))
    this.opts.onLog?.(`Restarting AudioIO in ${Math.round(delayMs)}ms...`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopped && gen === this.spawnGen) {
        this.spawnChild()
      }
    }, delayMs)
  }

  private spawnChild(): void {
    if (this.stopped) return
    const myGen = ++this.spawnGen
    const args = this.buildSpawnArgs()

    this.opts.onLog?.(`Launching ${this.opts.exePath} ${args.join(' ')}`)
    const proc = spawn(this.opts.exePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = proc
    this.rxBuf = Buffer.alloc(0)
    this.stderrDecoder = new StringDecoder('utf8')
    this.stderrCarry = ''
    this.lastStatusAtMs = Date.now()
    this.pingedStaleStatus = false
    this.writtenPcmBytesInUttByLane[1] = 0
    this.writtenPcmBytesInUttByLane[2] = 0
    this.droppedPcmBytesInUttByLane[1] = 0
    this.droppedPcmBytesInUttByLane[2] = 0

    proc.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (myGen !== this.spawnGen) return
      this.opts.onLog?.(`AudioIO stdin stream error (${err.code || 'ERR'}): ${err.message}`)
    })
    proc.stdout.on('error', (err: NodeJS.ErrnoException) => {
      if (myGen !== this.spawnGen) return
      this.opts.onLog?.(`AudioIO stdout stream error (${err.code || 'ERR'}): ${err.message}`)
    })
    proc.stderr.on('error', (err: NodeJS.ErrnoException) => {
      if (myGen !== this.spawnGen) return
      this.opts.onLog?.(`AudioIO stderr stream error (${err.code || 'ERR'}): ${err.message}`)
    })

    proc.stdout.on('data', (chunk: Buffer) => {
      if (myGen !== this.spawnGen) return
      this.restartAttempt = 0
      this.onStdoutData(chunk)
    })

    proc.stderr.on('data', (chunk: Buffer) => {
      if (myGen !== this.spawnGen) return
      this.stderrCarry += this.stderrDecoder.write(chunk)
      const parts = this.stderrCarry.split(/\r?\n/)
      this.stderrCarry = parts.pop() || ''
      for (const l of parts) {
        if (l.trim()) this.opts.onLog?.(l)
      }
    })

    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (myGen !== this.spawnGen) return
      this.opts.onLog?.(`AudioIO process error (${err.code || 'ERR'}): ${err.message}`)
      if (this.child === proc) this.child = null
      this.scheduleRestart(myGen)
    })

    proc.on('exit', (code, signal) => {
      if (myGen !== this.spawnGen) return
      const flushedTail = (this.stderrCarry + this.stderrDecoder.end()).trim()
      if (flushedTail) this.opts.onLog?.(flushedTail)
      this.stderrCarry = ''

      this.opts.onLog?.(`AudioIO exited (code=${code}, signal=${signal ?? 'none'})`)
      if (this.child === proc) this.child = null
      const now = Date.now()
      for (const ln of this.opts.lanes) {
        const abortEv: PlaybackAbortedEvent = {
          lane: ln,
          utteranceId: '',
          reason: 'device_reset',
          playedMs: 0,
          tsMs: now,
        }
        this.emit('playback_aborted', abortEv)
      }
      this.scheduleRestart(myGen)
    })
  }

  private onStdoutData(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length > 0 ? Buffer.concat([this.rxBuf, chunk]) : chunk
    while (this.rxBuf.length >= 8) {
      // Buscar Magic Bytes `0x54 0x47` ('TG') para resincronización determinista
      if (this.rxBuf[0] !== MAGIC_0 || this.rxBuf[1] !== MAGIC_1) {
        const nextIdx = this.rxBuf.indexOf(Buffer.from([MAGIC_0, MAGIC_1]), 1)
        if (nextIdx < 0) {
          // Conservar el último byte por si es `0x54` esperando `0x47` en el siguiente chunk
          this.rxBuf = this.rxBuf[this.rxBuf.length - 1] === MAGIC_0 ? this.rxBuf.subarray(this.rxBuf.length - 1) : Buffer.alloc(0)
          return
        }
        this.rxBuf = this.rxBuf.subarray(nextIdx)
        if (this.rxBuf.length < 8) return
      }

      const type = this.rxBuf[2]
      const lane = this.rxBuf[3]
      const len = this.rxBuf.readUInt32LE(4)
      const validType = type >= MSG_PCM_IN && type <= MSG_PLAYBACK_ABORTED
      const validLane = lane === 0 || lane === 1 || lane === 2

      if (!validType || !validLane || len > 4 * 1024 * 1024) {
        this.opts.onLog?.(`AudioIO invalid frame header (type=${type} lane=${lane} len=${len}), resyncing...`)
        this.rxBuf = this.rxBuf.subarray(2)
        continue
      }
      if (this.rxBuf.length < 8 + len) break
      const payload = Buffer.from(this.rxBuf.subarray(8, 8 + len))
      this.rxBuf = this.rxBuf.subarray(8 + len)
      this.dispatchFrame(type, lane, payload)
    }
  }

  private dispatchFrame(type: number, lane: number, payload: Buffer): void {
    if (type === MSG_PCM_IN) {
      const safeLane: KoreLaneNum = lane === 2 ? 2 : 1
      this.emit('pcm_in', safeLane, payload)
      return
    }
    try {
      const json = JSON.parse(payload.toString('utf8'))
      if (type === MSG_SERIAL_EVENT) {
        this.lastSerial = json as SerialSignalEvent
        this.emit('serial', this.lastSerial)
      } else if (type === MSG_STATUS) {
        this.lastStatus = json as AudioIoStatus
        this.lastStatusAtMs = Date.now()
        this.pingedStaleStatus = false
        this.emit('status', this.lastStatus)
      } else if (type === MSG_PLAYBACK_DONE) {
        const doneEv = json as PlaybackDoneEvent
        if (doneEv.lane === 1 || doneEv.lane === 2) {
          this.writtenPcmBytesInUttByLane[doneEv.lane] = 0
          this.droppedPcmBytesInUttByLane[doneEv.lane] = 0
        }
        this.emit('playback_done', doneEv)
      } else if (type === MSG_PLAYBACK_ABORTED) {
        const abortEv = json as PlaybackAbortedEvent
        if (abortEv.lane === 1 || abortEv.lane === 2) {
          this.writtenPcmBytesInUttByLane[abortEv.lane] = 0
          this.droppedPcmBytesInUttByLane[abortEv.lane] = 0
        }
        this.emit('playback_aborted', abortEv)
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`Failed parsing AudioIO JSON frame type=${type}: ${msg}`)
    }
  }
}
