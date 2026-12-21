/**
 * @module services/kore-native/engine/audio-io-client
 * @description Cliente Node.js 24/7 que gestiona el proceso nativo C# `TegKoreAudioIO.exe`
 *   (WASAPI Behringer UFO202 + `WdlResampling` + monitor hardware COM3 RS-232) mediante protocolo binario framed.
 *
 * @businessRules
 * - Mantiene separación física estricta de carriles (`lane=1` canal L / `lane=2` canal R).
 * - Protege `proc.stdin` contra `EPIPE` / `ERR_STREAM_DESTROYED` para que un reinicio de `TegKoreAudioIO.exe`
 *   nunca tumbe el proceso principal de Node.js.
 * - Reenvía flags de hardware (`--cts-lanes`, `--invert-cts`, `--invert-dsr`, `--invert-dcd`) y despacha
 *   `0x05 PLAYBACK_ABORTED` para garantizar cero deadlocks de micrófono tras cortes de cajera o USB.
 * - Si `TegKoreAudioIO.exe` muere inesperadamente, se auto-reinicia con backoff exponencial (1s -> 5s).
 *
 * @dataFlow
 * - `TegKoreAudioIO.exe` (stdout) -> `pcm_in` (16 kHz mono 40 ms), `serial` (`CTS/DSR/DCD`), `status`,
 *   `playback_done` (`0x04`), `playback_aborted` (`0x05`).
 * - `AudioIoClient` (stdin) -> `sendPcmOut(lane, pcm24k)`, `flushOut(lane)`, `markUtteranceEnd(lane, id)`.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type {
  AudioIoStatus,
  KoreLaneNum,
  PlaybackAbortedEvent,
  PlaybackDoneEvent,
  SerialSignalEvent,
} from './types'

const MSG_PCM_IN = 0x01
const MSG_SERIAL_EVENT = 0x02
const MSG_STATUS = 0x03
const MSG_PLAYBACK_DONE = 0x04
const MSG_PLAYBACK_ABORTED = 0x05

const CMD_PCM_OUT = 0x10
const CMD_FLUSH_OUT = 0x11
const CMD_UTTERANCE_END = 0x12
const CMD_PING = 0x13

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
  private stopped = false
  private rxBuf: Buffer = Buffer.alloc(0)
  private restartAttempt = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  public lastStatus: AudioIoStatus | null = null
  public lastSerial: SerialSignalEvent | null = null

  constructor(private readonly opts: AudioIoClientOptions) {
    super()
  }

  public start(): void {
    this.stopped = false
    this.spawnChild()
  }

  public stop(): void {
    this.stopped = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.child) {
      try {
        this.flushOut(0)
      } catch {
        // noop
      }
      try {
        this.child.stdin?.end()
      } catch {
        // noop
      }
      try {
        this.child.kill()
      } catch {
        // noop
      }
      this.child = null
    }
  }

  public sendPcmOut(lane: KoreLaneNum, pcm24kMono: Buffer): void {
    if (!pcm24kMono || pcm24kMono.length === 0) return
    this.writeFrame(CMD_PCM_OUT, lane, pcm24kMono)
  }

  public flushOut(lane: 0 | KoreLaneNum): void {
    this.writeFrame(CMD_FLUSH_OUT, lane, Buffer.alloc(0))
  }

  public markUtteranceEnd(lane: KoreLaneNum, utteranceId: string): void {
    this.writeFrame(CMD_UTTERANCE_END, lane, Buffer.from(utteranceId, 'utf8'))
  }

  public ping(): void {
    this.writeFrame(CMD_PING, 0, Buffer.alloc(0))
  }

  private writeFrame(cmd: number, lane: number, payload: Buffer): void {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableEnded) return
    const hdr = Buffer.allocUnsafe(6)
    hdr[0] = cmd
    hdr[1] = lane
    hdr.writeUInt32LE(payload.length, 2)
    try {
      stdin.write(payload.length > 0 ? Buffer.concat([hdr, payload]) : hdr, (err) => {
        if (err) {
          this.opts.onLog?.(`AudioIO stdin write error (ignored safely): ${err.message}`)
        }
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLog?.(`AudioIO stdin sync write error (ignored safely): ${msg}`)
    }
  }

  /** Construye los argumentos CLI para `TegKoreAudioIO.exe` (exportado para pruebas). */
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

  private spawnChild(): void {
    if (this.stopped) return
    const args = this.buildSpawnArgs()

    this.opts.onLog?.(`Launching ${this.opts.exePath} ${args.join(' ')}`)
    const proc = spawn(this.opts.exePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = proc
    this.rxBuf = Buffer.alloc(0)

    // CRÍTICO: capturar errores EPIPE en stdin/stdout/stderr para que nunca tumben Node.js
    proc.stdin.on('error', (err: NodeJS.ErrnoException) => {
      this.opts.onLog?.(`AudioIO stdin stream error (${err.code || 'ERR'}): ${err.message}`)
    })
    proc.stdout.on('error', (err: NodeJS.ErrnoException) => {
      this.opts.onLog?.(`AudioIO stdout stream error (${err.code || 'ERR'}): ${err.message}`)
    })
    proc.stderr.on('error', (err: NodeJS.ErrnoException) => {
      this.opts.onLog?.(`AudioIO stderr stream error (${err.code || 'ERR'}): ${err.message}`)
    })

    proc.stdout.on('data', (chunk: Buffer) => {
      this.restartAttempt = 0
      this.onStdoutData(chunk)
    })

    proc.stderr.on('data', (chunk: Buffer) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean)
      for (const l of lines) this.opts.onLog?.(l)
    })

    proc.on('error', (err) => {
      this.opts.onLog?.(`AudioIO process error: ${err.message}`)
    })

    proc.on('exit', (code, signal) => {
      this.opts.onLog?.(`AudioIO exited (code=${code}, signal=${signal ?? 'none'})`)
      if (this.child === proc) this.child = null
      // Notificar aborto en todos los carriles activos para que ningún Runner quede en deadlock de micrófono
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
      if (!this.stopped) {
        const delayMs = Math.min(5000, 1000 * Math.pow(1.6, this.restartAttempt++))
        this.opts.onLog?.(`Restarting AudioIO in ${Math.round(delayMs)}ms...`)
        this.restartTimer = setTimeout(() => this.spawnChild(), delayMs)
      }
    })
  }

  private onStdoutData(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length > 0 ? Buffer.concat([this.rxBuf, chunk]) : chunk
    while (this.rxBuf.length >= 6) {
      const type = this.rxBuf[0]
      const lane = this.rxBuf[1]
      const len = this.rxBuf.readUInt32LE(2)
      if (len > 4 * 1024 * 1024) {
        this.opts.onLog?.(`AudioIO protocol desync (len=${len}), resetting buffer.`)
        this.rxBuf = Buffer.alloc(0)
        return
      }
      if (this.rxBuf.length < 6 + len) break
      const payload = Buffer.from(this.rxBuf.subarray(6, 6 + len))
      this.rxBuf = this.rxBuf.subarray(6 + len)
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
        this.emit('status', this.lastStatus)
      } else if (type === MSG_PLAYBACK_DONE) {
        this.emit('playback_done', json as PlaybackDoneEvent)
      } else if (type === MSG_PLAYBACK_ABORTED) {
        this.emit('playback_aborted', json as PlaybackAbortedEvent)
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`Failed parsing AudioIO JSON frame type=${type}: ${msg}`)
    }
  }
}
