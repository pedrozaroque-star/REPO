/**
 * @module components/drive-thru/kore-audio
 * @description Utilidades de audio y señales físicas del navegador (browser audio & HME J1 hardware utilities)
 *   para el simulador "Kore Drive-Thru": captura del micrófono a PCM16 mono 16 kHz vía AudioWorklet, reproducción
 *   sin cortes (gapless playback) del audio PCM16 24 kHz de Gemini Live API, separación estéreo Dual-Lane con
 *   aislamiento digital `-∞ dB` (`L = Carril 1 HME J7` / `R = Carril 2 HME J16`) sobre una sola interfaz USB
 *   `Behringer UFO202-BK`, monitoreo secundario de voz de cajera (`KoreCashierChannelMonitor`) y puente de señales
 *   físicas `HME EOS|HD J1` vía Web Serial / USB HID (`KoreHeadsetSignalMonitor`).
 *
 * @businessRules
 * - Entrada hacia Gemini Live: PCM 16-bit signed, mono, 16 000 Hz, little-endian
 *   (`audio/pcm;rate=16000`), en bloques de 512 muestras (= 32 ms) para baja latencia, con filtro
 *   bloqueador de DC independiente por canal (`R = 0.995`, corte ~12.7 Hz) para interfaces USB sin DSP
 *   y Noise Gate adaptativo de campo cercano con confirmación de ataque (`2` bloques = 64 ms para impedir
 *   que clics/hiss aislados abran turnos fantasma en Gemini Live), pre-roll circular de `6` bloques (= 192 ms),
 *   histéresis Schmitt-Trigger (piso base 0.008 en silencio, hangover reducido a `512 ms` = 16 bloques para
 *   bajar latencia fin de turno, umbral de sostenimiento `sustainThresholdRms` con tope `0.0115`, seguimiento
 *   estacionario de hiss en cerrado + decaimiento tras 16 bloques, rastreador de piso de TV/radio
 *   `ambientFloorRms * 1.85` con techo `0.040` sin AGC y watchdog `maxContinuousOpenChunks = 115` que nunca
 *   corta voz cercana `>= 0.047` aunque hable >3.68 s seguidos).
 * - Salida de Gemini Live: PCM 16-bit signed, mono, little-endian a 24 000 Hz (se respeta el
 *   `rate=` del mimeType si el servidor manda otro valor), con velocidad configurable sin micro-pausas
 *   (`KORE_DEFAULT_PLAYBACK_RATE = 1.06`, rango `[0.95, 1.18]` escalando `playHead` y ventanas `outputRms` vía
 *   `computeScaledPlaybackDurationSec`), jitter buffer adaptativo anti-cortes
 *   (`75 ms` inicial / `135 ms` tras underrun Wi-Fi, `20 ms` en clips completos en RAM) y cola acústica
 *   `360 ms` + compensación automática de latencia de hardware (`ctx.baseLatency + ctx.outputLatency`).
 * - Separación Estéreo Dual-Lane (`L = HME J7` / `R = HME J16` sobre una sola `Behringer UFO202-BK`):
 *   * Captura (`KorePcm16Capture` / `extractLaneSample`): `channelMode: 'left'` extrae únicamente `input[0]` y
 *     `channelMode: 'right'` extrae únicamente `input[1]` (si el SO degrada la interfaz a 1 canal mono, `'right'`
 *     devuelve `0` exacto sin cruzar jamás Carril 1 dentro de Carril 2). Cada bloque reporta `leftRms`, `rightRms`
 *     e `inputChannels` para detectar al instante configuraciones mono en Windows.
 *   * Reproducción (`KorePlaybackQueue` / `buildLanePlaybackFrames`): en `'left'` o `'right'` construye un
 *     `AudioBuffer` de 2 canales con silencio digital exacto `0.0` (`-∞ dB`) en el canal opuesto y fuerza
 *     `destination.channelCount = Math.min(2, maxChannelCount || 2)` (`channelCountMode = 'explicit'`), permitiendo
 *     que dos pestañas de Chrome sobre Windows WASAPI Shared Mode produzcan `[Carril1_L, Carril2_R]` con cero fuga.
 *   * Prueba de poste (`playLaneTestTone`): tono bicanal de 2 notas (`587 Hz` → `880 Hz`, `~360 ms`, fade Hann sin clics)
 *     aislado únicamente al canal activo (`L`, `R` o ambos en `'both'`).
 * - Barge-in y Takeover inmediato: `KorePlaybackQueue.clear()` / `.stop()` detienen TODAS las fuentes
 *   programadas al instante (<1 ms) cuando el cliente interrumpe o cuando la cajera abre su línea `A1`.
 * - Cierre automático sin corte: `KorePlaybackQueue.remainingMs` expone los milisegundos restantes
 *   agendados en `AudioContext` para no cortar jamás la despedida de Kore al cerrar la sesión del auto.
 * - Auto-detección de Cajera en Headset (`A1` — Fase 15):
 *   1. `KoreCashierVadTracker` / `KoreCashierChannelMonitor`: detecta voz sostenida (`RMS >= 0.028` por
 *      `>= 128 ms`, con `600 ms` de hangover, `autoGainControl: false`) en un micrófono secundario (`cashierDeviceId`,
 *      descartando silenciosamente duplicados incluso cuando `'default'` resuelve al mismo mic primario) o en el
 *      Canal 2 (`Right`, `inputs[0][1]`) con `channelCountMode: 'max'` + `channelInterpretation: 'discrete'`
 *      (bloqueando falsos takeovers si Windows degradó la interfaz a 1 canal mono, y emitiendo PCM16 del canal
 *      derecho cuando se adjunta `stereoStream` para transcribir `role: 'cashier'`).
 *   2. `KoreHeadsetSignalMonitor`: lee en tienda física el puerto `J1` de la estación base `HME EOS|HD` vía
 *      Web Serial API (`navigator.serial` -> `getSignals().clearToSend` para `J1,2 /A1 Talk` en `<15 ms`, y
 *      `dataSetReady` con debounce para `J1,3–4 Relay 1` detección de vehículo) más respaldo USB HID (`F9`
 *      ignorando inputs editables).
 *
 * @dataFlow
 * - getUserMedia → MediaStreamSource → AudioWorkletNode('kore-pcm16-capture') → port.postMessage
 *   ({ pcm: ArrayBuffer LE, rms, leftRms, rightRms, inputChannels, isStereoInput }) → componente → base64 → WebSocket `realtimeInput.audio`.
 * - Mic secundario de cajera → `KoreCashierChannelMonitor` → `mixPcm16Buffers` (cuando mic primario transmite)
 *   o `onCashierPcmChunk` directo (cuando mic primario está en pausa) → transcripción continua en Gemini Live.
 * - WebSocket `serverContent.modelTurn.parts[].inlineData` (base64) → `decodePcm16ToFloat32`
 *   → `KorePlaybackQueue.enqueue()` → `buildLanePlaybackFrames()` → AudioBufferSourceNode (1ch o 2ch aislado) agendado en `AudioContext.currentTime`.
 *
 * @notes
 * - El AudioContext corre a la tasa nativa del dispositivo (44.1/48 kHz). NO se fuerza
 *   `sampleRate: 16000` porque Firefox rechaza conectar un MediaStream de otra tasa; el
 *   downsampling se hace dentro del worklet con un filtro de promedio (box filter / decimación
 *   con anti-aliasing básico) que soporta razones no enteras (44100/16000 = 2.75625) acarreando
 *   la posición fraccional entre bloques.
 * - `loadKoreCaptureWorklet` memoriza cada `AudioContext` en un `WeakSet` para permitir múltiples
 *   nodos `AudioWorkletNode` en el mismo contexto sin relanzar `registerProcessor`.
 * - Little-endian garantizado con `DataView.setInt16(..., true)` / `getInt16(..., true)`.
 * - Dual-Lane Stereo Split (`L=J7 / R=J16`): al instanciar `AudioWorkletNode` en modo carril separado se recomienda
 *   `channelCountMode: 'max'` y `channelInterpretation: 'discrete'` para evitar que Web Audio duplique una entrada
 *   mono de Windows sobre ambos canales (`L → L+R`) y para que `inputChannels` / `isStereoInput` reflejen fielmente
 *   el conteo real (`1` vs `2`). Soporta cambio en caliente vía `workletNode.port.postMessage({ channelMode })`
 *   reseteando acumuladores y filtro DC para evitar fuga residual entre carriles.
 * - Auditoría forense 61 pruebas (`2026-12-11`): se añadió filtro DC independiente por canal (`R = 0.995`),
 *   confirmación de ataque `2` bloques (`64 ms`) en `KoreNoiseGate` (bloquea clics/hiss aislados que generaban
 *   alucinaciones ASR tardías), línea base far-field acotada en `hasCrestPeak` (elimina cortes `forcedTvCut`
 *   a mitad de órdenes largas `>3.68 s`), hangover reducido a `512 ms` + jitter inicial `75 ms` (baja latencia),
 *   cola acústica `360 ms` + `baseLatency + outputLatency`, y blindaje `duplicateDevice` / `stereo_right` en
 *   `KoreCashierChannelMonitor`.
 */

/** Nombre registrado del procesador AudioWorklet. */
export const KORE_CAPTURE_PROCESSOR = 'kore-pcm16-capture'

/** Tasa objetivo de entrada exigida por Gemini Live API. */
export const KORE_INPUT_SAMPLE_RATE = 16000

/** Tasa por defecto de la salida de audio de Gemini Live API. */
export const KORE_OUTPUT_SAMPLE_RATE = 24000

/** Velocidad de reproducción por defecto (1.06×) para voz más ágil estilo Drive-Thru sin micro-pausas. */
export const KORE_DEFAULT_PLAYBACK_RATE = 1.06

/** Velocidad mínima permitida para la reproducción de audio de Kore. */
export const KORE_MIN_PLAYBACK_RATE = 0.95

/** Velocidad máxima permitida para la reproducción de audio de Kore. */
export const KORE_MAX_PLAYBACK_RATE = 1.18

/** Muestras por bloque enviado (512 @ 16 kHz = 32 ms). */
export const KORE_CHUNK_SAMPLES = 512

/** Colchón inicial (jitter buffer) para streaming WebSocket en vivo: 75 ms mantiene audio fluido con menor latencia de turno. */
export const KORE_INITIAL_JITTER_SEC = 0.075

/** Colchón adaptativo elevado (135 ms) cuando ocurre >= 1 underrun de red dentro de la misma respuesta en vivo. */
export const KORE_ADAPTIVE_HIGH_JITTER_SEC = 0.135

/** Colchón ultrarrápido (20 ms) para clips pregrabados completos ya decodificados en RAM (`localCompleteClip: true`). */
export const KORE_LOCAL_CLIP_JITTER_SEC = 0.020

/** Ventana de cola acústica post-playback (360 ms + latencia real de hardware) mientras el último sample sale del altavoz y viaja al mic. */
export const KORE_ECHO_TAIL_SEC = 0.36

/** Umbral RMS por defecto del Noise Gate en cuarto silencioso (con `autoGainControl: false` preserva sensibilidad suave 0.008+). */
export const KORE_DEFAULT_NOISE_GATE_RMS = 0.008

/** Bloques de pre-roll circular guardados al cerrar el Noise Gate (6 × 32 ms = 192 ms) para preservar íntegras sílabas iniciales y ataque. */
export const KORE_NOISE_GATE_PREROLL_CHUNKS = 6

/** Bloques consecutivos sobre el umbral requeridos para ABRIR el Noise Gate (2 × 32 ms = 64 ms) bloqueando clics/hiss aislados sin recortar "Sí"/"No". */
export const KORE_NOISE_GATE_ATTACK_CHUNKS = 2

/** Bloques de retención (hangover) al bajar del umbral (16 × 32 ms = 512 ms) equilibrando pausas naturales y baja latencia fin de turno. */
export const KORE_NOISE_GATE_HOLD_CHUNKS = 16

/** Factor de histéresis Schmitt-Trigger para mantener abierto el Noise Gate una vez iniciada la frase del cliente. */
export const KORE_NOISE_GATE_SUSTAIN_RATIO = 0.40

/** Tope máximo del umbral de sostenimiento en cuarto silencioso (permite continuar frases suaves a RMS 0.012+). */
export const KORE_NOISE_GATE_MAX_SUSTAIN_RMS = 0.0115

/** Tope máximo del umbral de sostenimiento adaptativo en poste HME real (`noiseSuppression: false`) con motor ralentí aprendido. */
export const KORE_NOISE_GATE_MAX_ADAPTIVE_SUSTAIN_RMS = 0.028

/** Bloques cerrados consecutivos (~512 ms = 16 × 32 ms) tras los cuales `ambientFloorRms` se ajusta suavemente al fondo estacionario. */
export const KORE_NOISE_GATE_CLOSED_DECAY_ONSET_CHUNKS = 16

/** Bloques acumulados de energía plana (~1.28 s = 40 × 32 ms) antes de elevar gradualmente el piso contra TV/ventilador/hiss. */
export const KORE_NOISE_GATE_ADAPT_ONSET_CHUNKS = 40

/** Multiplicador sobre `ambientFloorRms` para colocar el umbral efectivo por encima de la TV/radio de fondo. */
export const KORE_NOISE_GATE_FLOOR_MULTIPLIER = 1.85

/** Techo máximo del umbral dinámico del Noise Gate con `autoGainControl: false` (bloquea video/TV de fondo ~0.006–0.022 sin tragarse "Un flan" a 0.042+). */
export const KORE_NOISE_GATE_MAX_EFFECTIVE_RMS = 0.040

/** Watchdog de apertura continua sin picos cercanos (~3.68 s = 115 × 32 ms) para cortar monólogos planos de TV/YouTube sin cortar clientes reales. */
export const KORE_NOISE_GATE_MAX_CONTINUOUS_OPEN_CHUNKS = 115

/** Razón mínima de cresta dinámica sobre la línea base far-field acotada (`min(priorRolling, maxFloor) * 2.15`) que distingue voz cercana sobre TV. */
export const KORE_NOISE_GATE_CREST_MULTIPLIER = 2.15

/** Piso mínimo absoluto para considerar un pico con cresta de campo cercano. */
export const KORE_NOISE_GATE_MIN_CREST_PEAK_RMS = 0.045

/** Bloques consecutivos de silencio real (< umbral base) requeridos antes de decaer `ambientFloorRms` (~320 ms). */
export const KORE_NOISE_GATE_QUIET_DECAY_ONSET_CHUNKS = 10

/** Umbral RMS para detección automática de voz en el canal/micrófono secundario de cajera (sin AGC evita falsos disparos por ruido de cocina). */
export const KORE_CASHIER_VAD_RMS_THRESHOLD = 0.028

/** Duración mínima sostenida (ms) sobre el umbral RMS para disparar takeover por voz de cajera (4 bloques = 128 ms). */
export const KORE_CASHIER_VAD_MIN_SPEECH_MS = 128

/** Retención (hangover en ms) tras dejar de hablar la cajera para no cortar sílabas finales. */
export const KORE_CASHIER_VAD_HANGOVER_MS = 600

/** Intervalo de sondeo (ms) de señales EIA-232 (`CTS` / `DSR`) sobre Web Serial para respuesta <15 ms. */
export const KORE_SERIAL_POLL_MS = 15

/** Debounce (ms) de llegada de vehículo en `J1,3–4` (`Relay 1` / `DSR`). */
export const KORE_VEHICLE_ARRIVE_DEBOUNCE_MS = 400

/** Debounce (ms) de salida de vehículo en `J1,3–4` (`Relay 1` / `DSR`). */
export const KORE_VEHICLE_DEPART_DEBOUNCE_MS = 1500

/** Canal de audio asignado al carril de Drive-Thru sobre una interfaz USB estéreo (`Behringer UFO202-BK`). */
export type KoreLaneAudioChannel = 'both' | 'left' | 'right'

/** Modo de extracción de canal en el `AudioWorklet` de captura PCM16. */
export type KoreCaptureChannelMode = 'mix' | 'left' | 'right'

/** Payload emitido por `KorePcm16Capture` en cada bloque de `512` muestras a `16 kHz`. */
export interface KoreCaptureChunkPayload {
    pcm: ArrayBuffer
    rms: number
    leftRms: number
    rightRms: number
    inputChannels: number
    /** `true` cuando el hardware entrega >= 2 canales reales (estéreo confirmado para Dual-Lane / `stereo_right`). */
    isStereoInput: boolean
}

/** Buffers de reproducción construidos para un canal de carril (`1` canal mono o `2` canales con `-∞ dB` en el opuesto). */
export interface KoreLanePlaybackFrames {
    channels: 1 | 2
    left: Float32Array
    right?: Float32Array
}

function normalizeLaneAudioChannel(ch: unknown): KoreLaneAudioChannel {
    return ch === 'left' || ch === 'right' || ch === 'both' ? ch : 'both'
}

/**
 * Extrae una sola muestra de entrada con aislamiento total (`-∞ dB`) para Dual-Lane Stereo Split:
 * - `'left'` (Carril 1 · HME `J7`): devuelve únicamente `left` (`input[0]`), cero mezcla con `right`.
 * - `'right'` (Carril 2 · HME `J16`): devuelve únicamente `right` (`input[1]`) si `channels >= 2`;
 *   si el SO entrega solo 1 canal (`channels < 2`), devuelve `0` exacto sin cruzar jamás `left`.
 * - `'mix'` (estándar 1 carril): promedia `(left + right) / 2` cuando hay `>= 2` canales o devuelve `left` en mono.
 */
export function extractLaneSample(
    left: number,
    right: number,
    channels: number,
    mode: KoreCaptureChannelMode
): number {
    const ch = Number.isFinite(channels) ? Math.floor(channels) : 0
    if (ch <= 0) return 0
    const safeL = Number.isFinite(left) ? left : 0
    const safeR = Number.isFinite(right) ? right : 0
    if (mode === 'left') return safeL
    if (mode === 'right') return ch >= 2 ? safeR : 0
    return ch >= 2 ? (safeL + safeR) / 2 : safeL
}

/**
 * Construye los frames de reproducción por canal garantizando silencio digital exacto `0.0` (`-∞ dB`)
 * en el canal opuesto cuando se opera en modo Dual-Lane Stereo Split:
 * - `'left'` (Carril 1 · HME `J7`): `channels: 2`, `left = copia limpia`, `right = ceros exactos (0.0)`.
 * - `'right'` (Carril 2 · HME `J16`): `channels: 2`, `left = ceros exactos (0.0)`, `right = copia limpia`.
 * - `'both'` (estándar 1 carril): `channels: 1`, `left = copia limpia`.
 */
export function buildLanePlaybackFrames(
    samples: Float32Array,
    outputChannel: KoreLaneAudioChannel
): KoreLanePlaybackFrames {
    const len = samples.length
    const clean = new Float32Array(len)
    for (let i = 0; i < len; i++) {
        const v = samples[i]
        clean[i] = Number.isFinite(v) ? v : 0
    }
    if (outputChannel === 'left') {
        return {
            channels: 2,
            left: clean,
            right: new Float32Array(len),
        }
    }
    if (outputChannel === 'right') {
        return {
            channels: 2,
            left: new Float32Array(len),
            right: clean,
        }
    }
    return {
        channels: 1,
        left: clean,
    }
}

/**
 * Genera el buffer estéreo (2 canales) del tono de prueba de poste (`587 Hz` → `880 Hz`, `360 ms` total,
 * envolvente raised-cosine Hann sin clics) con silencio digital exacto `0.0` en el canal opuesto.
 */
export function buildLaneTestToneFrames(
    sampleRate: number,
    outputChannel: KoreLaneAudioChannel
): { channels: 2; left: Float32Array; right: Float32Array } {
    const safeRate = Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 192000 ? Math.round(sampleRate) : 48000
    const totalSamples = Math.max(2, Math.round(safeRate * 0.36))
    const note1Len = Math.round(safeRate * 0.17)
    const gapLen = Math.round(safeRate * 0.02)
    const note2Start = Math.min(totalSamples, note1Len + gapLen)
    const note2Len = Math.max(0, totalSamples - note2Start)
    const mono = new Float32Array(totalSamples)
    const peakAmp = 0.26

    const writeNote = (startIdx: number, length: number, freqHz: number, fadeOutSec: number) => {
        if (length <= 1) return
        const fadeIn = Math.min(Math.floor(length / 3), Math.max(1, Math.round(safeRate * 0.012)))
        const fadeOut = Math.min(Math.floor(length / 3), Math.max(1, Math.round(safeRate * fadeOutSec)))
        const omega = (2 * Math.PI * freqHz) / safeRate
        for (let k = 0; k < length; k++) {
            let env = 1
            if (k < fadeIn) {
                env = 0.5 * (1 - Math.cos((Math.PI * k) / fadeIn))
            } else if (k >= length - fadeOut) {
                const rem = length - 1 - k
                env = 0.5 * (1 - Math.cos((Math.PI * rem) / fadeOut))
            }
            const v = peakAmp * env * Math.sin(omega * k)
            mono[startIdx + k] = v === 0 ? 0 : v
        }
    }

    writeNote(0, Math.min(note1Len, totalSamples), 587, 0.015)
    writeNote(note2Start, note2Len, 880, 0.025)

    const ch = normalizeLaneAudioChannel(outputChannel)
    if (ch === 'left') {
        return { channels: 2, left: mono, right: new Float32Array(totalSamples) }
    }
    if (ch === 'right') {
        return { channels: 2, left: new Float32Array(totalSamples), right: mono }
    }
    return { channels: 2, left: mono, right: mono.slice() }
}

/**
 * Reproduce un tono agradable de prueba de 2 notas (`587 Hz` → `880 Hz`, `~360 ms`, fade suave sin clics)
 * usando un `AudioBuffer` de 2 canales con silencio digital exacto `0.0` en el canal opuesto
 * (`'left'` → Poste 1 `J7` Blanco, `'right'` → Poste 2 `J16` Rojo, `'both'` → ambos canales).
 */
export function playLaneTestTone(ctx: AudioContext, outputChannel: KoreLaneAudioChannel): void {
    if (!ctx || ctx.state === 'closed') return
    const ch = normalizeLaneAudioChannel(outputChannel)
    try {
        if (ctx.destination) {
            ctx.destination.channelCount = Math.min(2, ctx.destination.maxChannelCount || 2)
            ctx.destination.channelCountMode = 'explicit'
        }
    } catch {
        /* Entornos restringidos o mocks sin channelCount mutable */
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        void ctx.resume().catch(() => undefined)
    }
    const sampleRate = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000
    const frames = buildLaneTestToneFrames(sampleRate, ch)
    const buffer = ctx.createBuffer(2, frames.left.length, sampleRate)
    if (typeof buffer.copyToChannel === 'function') {
        buffer.copyToChannel(frames.left as Float32Array<ArrayBuffer>, 0)
        buffer.copyToChannel(frames.right as Float32Array<ArrayBuffer>, 1)
    } else if (typeof buffer.getChannelData === 'function') {
        buffer.getChannelData(0).set(frames.left)
        buffer.getChannelData(1).set(frames.right)
    }
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(ctx.destination)
    src.onended = () => {
        try { src.disconnect() } catch { /* noop */ }
    }
    const startAt = Number.isFinite(ctx.currentTime) ? ctx.currentTime + 0.01 : 0
    src.start(startAt)
}

/**
 * Código fuente del AudioWorkletProcessor. Se ejecuta en el AudioWorkletGlobalScope, donde
 * `sampleRate` es una variable global con la tasa real del AudioContext. Exportado para pruebas
 * de simulación (se evalúa en Node con un AudioWorkletProcessor falso).
 *
 * Opciones soportadas en `processorOptions`:
 * - `targetRate` (default 16000)
 * - `chunkSamples` (default 512)
 * - `channelMode`: `'mix'` (default, promedia todos los canales), `'left'` (solo `input[0]`), `'right'` (solo `input[1]`, o `0` si hay 1 canal)
 * - `emitChannelRms`: `boolean` (conservado por compatibilidad; ahora cada bloque siempre incluye `leftRms`, `rightRms` e `inputChannels`)
 */
export const KORE_CAPTURE_WORKLET_SOURCE = `
class KorePcm16Capture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.outRate = opts.targetRate || ${KORE_INPUT_SAMPLE_RATE};
    this.chunkSamples = opts.chunkSamples || ${KORE_CHUNK_SAMPLES};
    this.channelMode = (opts.channelMode === 'left' || opts.channelMode === 'right' || opts.channelMode === 'mix')
      ? opts.channelMode
      : 'mix';
    this.emitChannelRms = Boolean(opts.emitChannelRms);
    this.dcBlock = opts.dcBlock !== false;
    // Razón de decimación (ej. 48000/16000 = 3, 44100/16000 = 2.75625)
    const inRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
    this.ratio = inRate / this.outRate;
    this.acc = 0;
    this.leftAcc = 0;
    this.rightAcc = 0;
    this.accCount = 0;
    this.pos = 0;
    // Estados independientes del filtro bloqueador de DC por canal (R = 0.995 @ 16 kHz -> corte ~12.7 Hz, preserva -∞ dB exacto en ceros)
    this.dcPrevIn = 0;
    this.dcPrevOut = 0;
    this.dcPrevInL = 0;
    this.dcPrevOutL = 0;
    this.dcPrevInR = 0;
    this.dcPrevOutR = 0;
    this.buffer = new ArrayBuffer(this.chunkSamples * 2);
    this.view = new DataView(this.buffer);
    this.outIdx = 0;
    this.sumSquares = 0;
    this.leftSumSquares = 0;
    this.rightSumSquares = 0;
    this.lastInputChannels = 0;
    if (this.port) {
      this.port.onmessage = (event) => {
        const data = event && event.data;
        if (data && (data.channelMode === 'mix' || data.channelMode === 'left' || data.channelMode === 'right')) {
          if (this.channelMode !== data.channelMode) {
            this.channelMode = data.channelMode;
            this.acc = 0;
            this.leftAcc = 0;
            this.rightAcc = 0;
            this.accCount = 0;
            this.dcPrevIn = 0;
            this.dcPrevOut = 0;
          }
        }
      };
    }
  }

  applyDcBlock(x, prevIn, prevOut) {
    if (!this.dcBlock) return { y: x, prevIn: x, prevOut: x };
    if (x === 0 && prevIn === 0 && prevOut === 0) return { y: 0, prevIn: 0, prevOut: 0 };
    let y = x - prevIn + 0.995 * prevOut;
    if (!Number.isFinite(y) || Math.abs(y) < 1e-12) y = 0;
    return { y: y, prevIn: x, prevOut: y };
  }

  emit(sample, leftSample, rightSample) {
    const fS = this.applyDcBlock(sample, this.dcPrevIn, this.dcPrevOut);
    this.dcPrevIn = fS.prevIn;
    this.dcPrevOut = fS.prevOut;
    const fL = this.applyDcBlock(leftSample, this.dcPrevInL, this.dcPrevOutL);
    this.dcPrevInL = fL.prevIn;
    this.dcPrevOutL = fL.prevOut;
    const fR = this.applyDcBlock(rightSample, this.dcPrevInR, this.dcPrevOutR);
    this.dcPrevInR = fR.prevIn;
    this.dcPrevOutR = fR.prevOut;

    // Clamp a [-1, 1] y conversión a Int16 con signo (little-endian explícito)
    const s = fS.y > 1 ? 1 : (fS.y < -1 ? -1 : fS.y);
    const ls = fL.y > 1 ? 1 : (fL.y < -1 ? -1 : fL.y);
    const rs = fR.y > 1 ? 1 : (fR.y < -1 ? -1 : fR.y);
    const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    this.view.setInt16(this.outIdx * 2, int16, true);
    this.sumSquares += s * s;
    this.leftSumSquares += ls * ls;
    this.rightSumSquares += rs * rs;
    this.outIdx++;
    if (this.outIdx >= this.chunkSamples) {
      const rms = Math.sqrt(this.sumSquares / this.chunkSamples);
      const leftRms = Math.sqrt(this.leftSumSquares / this.chunkSamples);
      const rightRms = Math.sqrt(this.rightSumSquares / this.chunkSamples);
      const full = this.buffer;
      this.port.postMessage(
        {
          pcm: full,
          rms: rms,
          leftRms: leftRms,
          rightRms: rightRms,
          inputChannels: this.lastInputChannels,
          isStereoInput: this.lastInputChannels >= 2,
        },
        [full]
      );
      this.buffer = new ArrayBuffer(this.chunkSamples * 2);
      this.view = new DataView(this.buffer);
      this.outIdx = 0;
      this.sumSquares = 0;
      this.leftSumSquares = 0;
      this.rightSumSquares = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    const channels = input.length;
    this.lastInputChannels = channels;
    const frames = input[0].length;
    for (let i = 0; i < frames; i++) {
      const lRaw = input[0][i];
      const l = Number.isFinite(lRaw) ? lRaw : 0;
      const rRaw = channels > 1 && input[1] ? input[1][i] : 0;
      const r = Number.isFinite(rRaw) ? rRaw : 0;
      let s = 0;
      if (this.channelMode === 'right') {
        s = channels > 1 && input[1] ? r : 0;
      } else if (this.channelMode === 'left') {
        s = l;
      } else if (channels > 1) {
        let sum = 0;
        let validChannels = 0;
        for (let c = 0; c < channels; c++) {
          const ch = input[c];
          if (ch) {
            const v = ch[i];
            sum += Number.isFinite(v) ? v : 0;
            validChannels++;
          }
        }
        s = validChannels > 0 ? sum / validChannels : 0;
      } else {
        s = l;
      }
      if (!Number.isFinite(s)) s = 0;
      this.acc += s;
      this.leftAcc += l;
      this.rightAcc += r;
      this.accCount++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        const avg = this.accCount > 0 ? this.acc / this.accCount : s;
        const leftAvg = this.accCount > 0 ? this.leftAcc / this.accCount : l;
        const rightAvg = this.accCount > 0 ? this.rightAcc / this.accCount : r;
        this.acc = 0;
        this.leftAcc = 0;
        this.rightAcc = 0;
        this.accCount = 0;
        while (this.pos >= this.ratio) {
          this.pos -= this.ratio;
          this.emit(avg, leftAvg, rightAvg);
        }
      }
    }
    return true;
  }
}
registerProcessor('${KORE_CAPTURE_PROCESSOR}', KorePcm16Capture);
`

const registeredWorkletContexts = new WeakSet<AudioContext>()

/** Registra el worklet de captura en el AudioContext indicado (idempotente por contexto, Blob URL revocada). */
export async function loadKoreCaptureWorklet(ctx: AudioContext): Promise<void> {
    if (registeredWorkletContexts.has(ctx)) return
    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
        throw new Error('AUDIO_WORKLET_UNSUPPORTED')
    }
    const blob = new Blob([KORE_CAPTURE_WORKLET_SOURCE], { type: 'application/javascript' })
    const url = URL.createObjectURL(blob)
    try {
        await ctx.audioWorklet.addModule(url)
        registeredWorkletContexts.add(ctx)
    } finally {
        URL.revokeObjectURL(url)
    }
}

/** Codifica bytes a base64 en bloques (evita `Maximum call stack` con buffers grandes). */
export function bytesToBase64(bytes: Uint8Array): string {
    let binary = ''
    const step = 0x2000
    for (let i = 0; i < bytes.length; i += step) {
        const slice = bytes.subarray(i, Math.min(i + step, bytes.length))
        binary += String.fromCharCode.apply(null, Array.from(slice))
    }
    return btoa(binary)
}

/** Decodifica base64 a bytes. Devuelve arreglo vacío si el texto es inválido. */
export function base64ToBytes(b64: string): Uint8Array {
    try {
        const binary = atob(b64)
        const out = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
        return out
    } catch {
        return new Uint8Array(0)
    }
}

/** Convierte PCM16 little-endian a Float32 [-1, 1). Ignora un byte final impar. */
export function decodePcm16ToFloat32(bytes: Uint8Array): Float32Array {
    const samples = Math.floor(bytes.byteLength / 2)
    const out = new Float32Array(samples)
    const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2)
    for (let i = 0; i < samples; i++) {
        out[i] = view.getInt16(i * 2, true) / 32768
    }
    return out
}

/**
 * Mezcla dos bloques PCM16 little-endian a 16 kHz muestra por muestra con saturación suave
 * (`[-32768, 32767]`), manteniendo intacta la cadencia de reloj de `realtimeInput.audio`.
 */
export function mixPcm16Buffers(primary: ArrayBuffer, secondary: ArrayBuffer): ArrayBuffer {
    if (secondary.byteLength === 0) return primary
    if (primary.byteLength === 0) return secondary
    const samples = Math.floor(Math.max(primary.byteLength, secondary.byteLength) / 2)
    const pSamples = Math.floor(primary.byteLength / 2)
    const sSamples = Math.floor(secondary.byteLength / 2)
    const out = new ArrayBuffer(samples * 2)
    const pView = new DataView(primary)
    const sView = new DataView(secondary)
    const oView = new DataView(out)
    for (let i = 0; i < samples; i++) {
        const a = i < pSamples ? pView.getInt16(i * 2, true) : 0
        const b = i < sSamples ? sView.getInt16(i * 2, true) : 0
        const sum = a + b
        const clamped = sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum
        oView.setInt16(i * 2, clamped, true)
    }
    return out
}

/** Extrae la tasa de muestreo de un mimeType tipo `audio/pcm;rate=24000`. */
export function parsePcmRate(mimeType: string | undefined | null, fallback = KORE_OUTPUT_SAMPLE_RATE): number {
    if (!mimeType) return fallback
    const match = /rate=(\d+)/i.exec(mimeType)
    const rate = match ? Number(match[1]) : NaN
    return Number.isFinite(rate) && rate >= 3000 && rate <= 192000 ? rate : fallback
}

/**
 * Acota la velocidad de reproducción (`playbackRate`) al rango seguro `[0.95, 1.18]`.
 * Si el valor no es finito o es `<= 0`, devuelve `KORE_DEFAULT_PLAYBACK_RATE` (`1.06`).
 */
export function clampKorePlaybackRate(rate: number): number {
    if (!Number.isFinite(rate) || rate <= 0) return KORE_DEFAULT_PLAYBACK_RATE
    return Math.min(KORE_MAX_PLAYBACK_RATE, Math.max(KORE_MIN_PLAYBACK_RATE, rate))
}

/**
 * Calcula la duración real en segundos de un bloque PCM al reproducirse a `playbackRate`:
 * `(sampleCount / safeRate) / clampKorePlaybackRate(playbackRate)`.
 * Evita micro-pausas y tartamudeo entre bloques de `24 kHz` y mantiene sincronizado el escudo anti-eco.
 */
export function computeScaledPlaybackDurationSec(
    sampleCount: number,
    sampleRate: number,
    playbackRate: number
): number {
    if (!Number.isFinite(sampleCount) || sampleCount <= 0) return 0
    const safeRate =
        Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : KORE_OUTPUT_SAMPLE_RATE
    return (sampleCount / safeRate) / clampKorePlaybackRate(playbackRate)
}

/**
 * Cola de reproducción sin cortes: agenda cada bloque exactamente al terminar el anterior
 * usando el reloj del AudioContext. `clear()` / `stop()` implementan barge-in y silenciamiento instantáneo.
 */
export interface KorePlaybackEnvelopeWindow {
    startSec: number
    endSec: number
    rms: number
}

export interface KorePlaybackQueueOptions {
    /** Canal de salida en modo Dual-Lane Stereo Split (`'both'` estándar, `'left'` Carril 1 J7, `'right'` Carril 2 J16). */
    outputChannel?: KoreLaneAudioChannel
    /** Velocidad de reproducción (playbackRate) para agilidad Drive-Thru (default `1.06`, rango `[0.95, 1.18]`). */
    playbackRate?: number
}

export class KorePlaybackQueue {
    private ctx: AudioContext
    private output: AudioNode
    private outputChannel: KoreLaneAudioChannel = 'both'
    private playbackRate: number = KORE_DEFAULT_PLAYBACK_RATE
    private playHead = 0
    private sources = new Set<AudioBufferSourceNode>()
    private onActiveChange: (active: boolean) => void
    private envelopeWindows: KorePlaybackEnvelopeWindow[] = []
    private burstStartedAtSec = -1
    private lastScheduledEndSec = -1
    private lastNaturalEndSec = -1
    private recentUnderruns = 0
    private turnSealed = false

    constructor(
        ctx: AudioContext,
        output: AudioNode,
        onActiveChange: (active: boolean) => void,
        opts?: KorePlaybackQueueOptions | KoreLaneAudioChannel
    ) {
        this.ctx = ctx
        this.output = output
        this.onActiveChange = onActiveChange
        this.outputChannel = normalizeLaneAudioChannel(
            typeof opts === 'string' ? opts : opts?.outputChannel
        )
        this.playbackRate =
            typeof opts === 'object' && opts !== null && typeof opts.playbackRate === 'number'
                ? clampKorePlaybackRate(opts.playbackRate)
                : KORE_DEFAULT_PLAYBACK_RATE
        this.configureStereoOutput()
    }

    /** Configura salida estéreo explícita de 2 canales cuando el carril está aislado a `'left'` o `'right'`. */
    private configureStereoOutput(): void {
        if (this.outputChannel !== 'left' && this.outputChannel !== 'right') return
        try {
            const dest = this.ctx.destination
            if (dest) {
                dest.channelCount = Math.min(2, dest.maxChannelCount || 2)
                dest.channelCountMode = 'explicit'
            }
        } catch {
            /* Entornos restringidos o mocks sin channelCount mutable */
        }
        try {
            if (this.output && this.output !== this.ctx.destination) {
                this.output.channelCount = 2
                this.output.channelCountMode = 'explicit'
            }
        } catch {
            /* noop */
        }
    }

    /** Cambia en caliente el canal de salida (`'both' | 'left' | 'right'`) para los siguientes bloques encolados. */
    setOutputChannel(ch: KoreLaneAudioChannel): void {
        this.outputChannel = normalizeLaneAudioChannel(ch)
        this.configureStereoOutput()
    }

    /** Devuelve el canal de salida activo (`'both' | 'left' | 'right'`). */
    getOutputChannel(): KoreLaneAudioChannel {
        return this.outputChannel
    }

    /** Cambia en caliente la velocidad de reproducción (`[0.95, 1.18]`) para los siguientes bloques encolados. */
    setPlaybackRate(rate: number): void {
        this.playbackRate = clampKorePlaybackRate(rate)
    }

    /** Devuelve la velocidad de reproducción activa (`playbackRate`, default `1.06`). */
    getPlaybackRate(): number {
        return this.playbackRate
    }

    get isActive(): boolean {
        return this.sources.size > 0
    }

    get recentUnderrunCount(): number {
        return this.recentUnderruns
    }

    /** Milisegundos restantes de audio agendado en el reloj del AudioContext (0 si no hay reproducción). */
    get remainingMs(): number {
        return this.ctx.state === 'closed' || this.sources.size === 0
            ? 0
            : Math.max(0, Math.round((this.playHead - this.ctx.currentTime) * 1000))
    }

    /** Latencia combinada de salida del dispositivo (`baseLatency + outputLatency`), acotada a `[0, 0.25 s]`. */
    getHardwareOutputLatencySec(): number {
        const c = this.ctx as AudioContext & { baseLatency?: number; outputLatency?: number }
        const base = typeof c.baseLatency === 'number' && Number.isFinite(c.baseLatency) && c.baseLatency > 0 ? c.baseLatency : 0
        const out = typeof c.outputLatency === 'number' && Number.isFinite(c.outputLatency) && c.outputLatency > 0 ? c.outputLatency : 0
        return Math.min(0.25, base + out)
    }

    /** Máximo RMS de salida programado en `[currentTime - lookbackSec - hwLatency, currentTime + 0.02]` (0 si el contexto cerró). */
    getRecentOutputRms(lookbackSec = 0.28): number {
        if (this.ctx.state === 'closed' || this.envelopeWindows.length === 0) return 0
        const now = this.ctx.currentTime
        const hwLatency = this.getHardwareOutputLatencySec()
        const winMin = now - Math.max(0, lookbackSec) - hwLatency
        const winMax = now + 0.02
        let maxRms = 0
        for (const w of this.envelopeWindows) {
            if (w.endSec >= winMin && w.startSec <= winMax && w.rms > maxRms) {
                maxRms = w.rms
            }
        }
        return maxRms
    }

    /** Milisegundos transcurridos desde el inicio de la ráfaga activa o dentro de la cola acústica (0 si inactivo). */
    getPlaybackElapsedMs(): number {
        if (this.ctx.state === 'closed' || this.burstStartedAtSec < 0 || !this.isEchoShieldActive()) return 0
        return Math.max(0, Math.round((this.ctx.currentTime - this.burstStartedAtSec) * 1000))
    }

    /** `true` mientras hay fuentes activas O durante la cola acústica `tailSec` (360 ms) + latencia real del hardware posterior al último sample. */
    isEchoShieldActive(tailSec = KORE_ECHO_TAIL_SEC): boolean {
        if (this.ctx.state === 'closed') return false
        if (this.sources.size > 0) return true
        const hwLatency = this.getHardwareOutputLatencySec()
        return this.lastScheduledEndSec >= 0 && this.ctx.currentTime <= this.lastScheduledEndSec + Math.max(0, tailSec) + hwLatency
    }

    /** Resetea el contador de underruns al concluir limpiamente un turno (`sc.turnComplete`) sin borrar la cola de eco activa. */
    resetUnderruns(): void {
        this.recentUnderruns = 0
        this.turnSealed = true
        if (this.sources.size === 0) {
            this.lastNaturalEndSec = -1
            this.burstStartedAtSec = -1
            this.turnSealed = false
        }
    }

    enqueue(samples: Float32Array, sampleRate: number, opts?: { localCompleteClip?: boolean }): void {
        if (samples.length === 0 || this.ctx.state === 'closed') return
        if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
            void this.ctx.resume().catch(() => undefined)
        }
        this.turnSealed = false
        const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : KORE_OUTPUT_SAMPLE_RATE
        const frames = buildLanePlaybackFrames(samples, this.outputChannel)
        const buffer = this.ctx.createBuffer(frames.channels, samples.length, safeRate)
        const writeChannel = (channelIdx: number, channelData: Float32Array) => {
            if (typeof buffer.copyToChannel === 'function') {
                buffer.copyToChannel(channelData as Float32Array<ArrayBuffer>, channelIdx)
            } else if (typeof buffer.getChannelData === 'function') {
                buffer.getChannelData(channelIdx).set(channelData)
            }
        }
        writeChannel(0, frames.left)
        if (frames.channels === 2 && frames.right) {
            writeChannel(1, frames.right)
        }
        const src = this.ctx.createBufferSource()
        src.buffer = buffer
        const activePlaybackRate = clampKorePlaybackRate(this.playbackRate)
        if (src.playbackRate && typeof src.playbackRate === 'object') {
            src.playbackRate.value = activePlaybackRate
        }
        src.connect(this.output)
        const now = this.ctx.currentTime
        if (this.playHead < now + 0.008) {
            const hadRecentNaturalEnd = this.lastNaturalEndSec >= 0 && now - this.lastNaturalEndSec < 0.45
            if (hadRecentNaturalEnd && !opts?.localCompleteClip) {
                this.recentUnderruns = Math.min(3, this.recentUnderruns + 1)
            }
            const jitterSec = opts?.localCompleteClip
                ? KORE_LOCAL_CLIP_JITTER_SEC
                : this.recentUnderruns > 0
                    ? KORE_ADAPTIVE_HIGH_JITTER_SEC
                    : KORE_INITIAL_JITTER_SEC
            this.playHead = now + jitterSec
            if ((this.sources.size === 0 && !hadRecentNaturalEnd) || this.burstStartedAtSec < 0) {
                this.burstStartedAtSec = this.playHead
            }
        }
        const scheduledStart = this.playHead
        const durationSec = computeScaledPlaybackDurationSec(samples.length, safeRate, activePlaybackRate)
        src.start(scheduledStart)
        this.playHead = scheduledStart + durationSec
        this.lastScheduledEndSec = Math.max(this.lastScheduledEndSec, this.playHead)

        // Ventanas de energía de 32 ms escaladas por `playbackRate` para acoplar umbral anti-eco a `outputRms` real
        const pruneBefore = now - 0.65
        if (this.envelopeWindows.length > 0 && this.envelopeWindows[0].endSec < pruneBefore) {
            this.envelopeWindows = this.envelopeWindows.filter(w => w.endSec >= pruneBefore)
        }
        const winSamples = Math.max(1, Math.round(safeRate * 0.032))
        for (let offset = 0; offset < samples.length; offset += winSamples) {
            const endIdx = Math.min(samples.length, offset + winSamples)
            const count = endIdx - offset
            let sumSq = 0
            for (let i = offset; i < endIdx; i++) {
                const s = samples[i]
                if (Number.isFinite(s)) sumSq += s * s
            }
            const rms = count > 0 ? Math.sqrt(sumSq / count) : 0
            this.envelopeWindows.push({
                startSec: scheduledStart + computeScaledPlaybackDurationSec(offset, safeRate, activePlaybackRate),
                endSec: scheduledStart + computeScaledPlaybackDurationSec(endIdx, safeRate, activePlaybackRate),
                rms,
            })
        }

        const wasActive = this.sources.size > 0
        this.sources.add(src)
        if (!wasActive) this.onActiveChange(true)
        src.onended = () => {
            try { src.disconnect() } catch { /* noop */ }
            if (this.sources.delete(src) && this.sources.size === 0) {
                if (this.turnSealed) {
                    // Turno concluido por sc.turnComplete: el siguiente bloque será turno nuevo (no underrun ni salto de Régimen 1)
                    this.lastNaturalEndSec = -1
                    this.burstStartedAtSec = -1
                    this.turnSealed = false
                } else {
                    this.lastNaturalEndSec = this.ctx.currentTime
                }
                this.onActiveChange(false)
            }
        }
    }

    /** Detiene y vacía todo lo programado (barge-in / takeover de cajera / fin de sesión). */
    clear(): void {
        const hadSources = this.sources.size > 0
        for (const src of this.sources) {
            src.onended = null
            try { src.stop() } catch { /* ya detenida */ }
            try { src.disconnect() } catch { /* ya desconectada */ }
        }
        this.sources.clear()
        this.playHead = 0
        this.envelopeWindows = []
        this.burstStartedAtSec = -1
        this.lastScheduledEndSec = -1
        this.lastNaturalEndSec = -1
        this.recentUnderruns = 0
        this.turnSealed = false
        if (hadSources) this.onActiveChange(false)
    }

    /** Alias semántico de `clear()` para silenciar de inmediato la voz de Kore al abrir línea `A1`. */
    stop(): void {
        this.clear()
    }
}

/** Alias de compatibilidad para `KorePlaybackQueue`. */
export { KorePlaybackQueue as KorePcmPlayer }

export interface KoreNoiseGateResult {
    chunksToSend: ArrayBuffer[]
    effectiveRms: number
    effectiveThresholdRms: number
    ambientFloorRms: number
    gated: boolean
    speechActive: boolean
    speechJustEnded: boolean
    /** `true` cuando `maxContinuousOpenChunks` (~3.68 s = 115 bloques) corta un monólogo plano de TV/YouTube sin cresta cercana. */
    forcedTvCut?: boolean
}

/**
 * Filtro anti-ruido adaptativo de campo cercano con histéresis Schmitt-Trigger (Adaptive Near-Field Noise Gate):
 * - En cuartos silenciosos mantiene `threshold = 0.008`, `attackChunks = 2` (64 ms para bloquear clics/hiss aislados
 *   sin abrir turnos fantasma en Gemini Live), `preRollQueue = 6` (192 ms) y `holdChunks = 16` (512 ms) para preservar
 *   sílabas iniciales ("su-perburito"), palabras cortas ("Sí"/"No") y reducir la latencia acumulada al fin de turno.
 * - Con `autoGainControl: false`, topa `effectiveThresholdRms` en `0.040` para silenciar video/TV de fondo (`0.006–0.022`)
 *   sin tragarse órdenes cortas del cliente ("Un flan" a `0.042+`).
 * - Histéresis Schmitt-Trigger (`sustainThresholdRms`): exige `effectiveThresholdRms` para ABRIR desde cerrado, pero una vez
 *   ABIERTO sostiene el gate con `sustainThresholdRms <= 0.0115` para no mutilar palabras finales más suaves (`0.012–0.020`).
 * - Seguimiento estacionario en cerrado (`closedStreakChunks >= 16`, ~512 ms): converge `ambientFloorRms` suavemente
 *   hacia `closedStationaryRms * 0.85` tanto hacia abajo (al apagarse ruido/TV) como hacia arriba (hiss constante de
 *   ventilador/Behringer sin DSP), mientras el watchdog `maxContinuousOpenChunks = 115` (~3.68 s) corta TV plana sin
 *   interrumpir nunca voz cercana `>= 0.047`.
 */
export class KoreNoiseGate {
    private enabled: boolean
    private threshold: number
    private holdChunks: number
    private preRollChunks: number
    private attackChunks: number
    private maxContinuousOpenChunks: number
    private holdRemaining = 0
    private open = false
    private attackConsecutiveChunks = 0
    private preRollQueue: ArrayBuffer[] = []
    private ambientFloorRms = 0
    private closedStationaryRms = 0
    private farFieldCandidateRms = 0
    private rollingOpenRms = 0
    private sustainedFarFieldChunks = 0
    private quietStreakChunks = 0
    private closedStreakChunks = 0
    private continuousOpenWithoutNearPeakChunks = 0
    private recentOpenAvgRms = 0
    private postSpeechSilenceChunks = 0
    private idleKeepaliveCounter = 0
    private primarySpeakerPeakRms = 0
    private primarySpeakerSamples = 0
    private silenceCache = new Map<number, ArrayBuffer>()

    constructor(opts?: {
        enabled?: boolean
        threshold?: number
        holdChunks?: number
        preRollChunks?: number
        attackChunks?: number
        maxContinuousOpenChunks?: number
    }) {
        this.enabled = opts?.enabled !== false
        this.threshold =
            typeof opts?.threshold === 'number' && Number.isFinite(opts.threshold) && opts.threshold >= 0
                ? opts.threshold
                : KORE_DEFAULT_NOISE_GATE_RMS
        this.holdChunks =
            typeof opts?.holdChunks === 'number' && Number.isInteger(opts.holdChunks) && opts.holdChunks >= 0
                ? opts.holdChunks
                : KORE_NOISE_GATE_HOLD_CHUNKS
        this.preRollChunks =
            typeof opts?.preRollChunks === 'number' && Number.isInteger(opts.preRollChunks) && opts.preRollChunks >= 0
                ? Math.min(20, opts.preRollChunks)
                : KORE_NOISE_GATE_PREROLL_CHUNKS
        this.attackChunks =
            typeof opts?.attackChunks === 'number' && Number.isInteger(opts.attackChunks) && opts.attackChunks >= 1
                ? Math.min(6, opts.attackChunks)
                : KORE_NOISE_GATE_ATTACK_CHUNKS
        this.maxContinuousOpenChunks =
            typeof opts?.maxContinuousOpenChunks === 'number' &&
            Number.isInteger(opts.maxContinuousOpenChunks) &&
            opts.maxContinuousOpenChunks >= 30
                ? opts.maxContinuousOpenChunks
                : KORE_NOISE_GATE_MAX_CONTINUOUS_OPEN_CHUNKS
    }

    get isEnabled(): boolean {
        return this.enabled
    }

    get isOpen(): boolean {
        return this.open
    }

    get thresholdRms(): number {
        return this.threshold
    }

    get ambientFloorRmsValue(): number {
        return this.ambientFloorRms
    }

    /** Nivel RMS suavizado de la voz cercana del hablante principal (conductor en ventana). */
    get primarySpeakerRmsValue(): number {
        return this.primarySpeakerPeakRms
    }

    /** Número de turnos confirmados usados para calibrar al hablante principal en el auto actual. */
    get primarySpeakerSampleCount(): number {
        return this.primarySpeakerSamples
    }

    /**
     * Registra un turno real confirmado del hablante principal (quien inició la orden en la ventana)
     * para estimar su proximidad acústica y evitar que voces lejanas de copiloto/asiento trasero/niños
     * interrumpan (barge-in) a Kore mientras responde.
     */
    recordPrimarySpeakerSpeech(rms: number): number {
        const safe = Number.isFinite(rms) && rms > 0 ? Math.min(0.18, rms) : 0
        if (safe < 0.025) return this.primarySpeakerPeakRms
        if (this.primarySpeakerSamples === 0 || this.primarySpeakerPeakRms === 0) {
            this.primarySpeakerPeakRms = safe
        } else {
            // Decaimiento 0.18 permite adaptarse en 1-2 turnos si el conductor se inclinó y luego se recargó
            const alpha = safe >= this.primarySpeakerPeakRms ? 0.30 : 0.18
            this.primarySpeakerPeakRms = this.primarySpeakerPeakRms * (1 - alpha) + safe * alpha
        }
        this.primarySpeakerSamples = Math.min(200, this.primarySpeakerSamples + 1)
        return this.primarySpeakerPeakRms
    }

    /**
     * Calcula el piso RMS anti-acompañante para barge-in mientras Kore habla:
     * - Inactivo (`0`) si el hablante principal aún no se calibra (`< 2` turnos) o habla muy suave (`< 0.045`).
     * - Activo en `clamp(primarySpeakerPeakRms * 0.48, 0.026, noAec ? 0.050 : 0.048)` para bloquear voces
     *   lejanas de acompañante (hombre/mujer/niño en cabina) sin bloquear jamás al conductor recargado a `0.055+`.
     */
    getCompanionBargeInFloorRms(opts?: { noAec?: boolean }): number {
        if (this.primarySpeakerSamples < 2 || this.primarySpeakerPeakRms < 0.045) return 0
        const maxFloor = opts?.noAec ? 0.050 : 0.048
        return Math.min(maxFloor, Math.max(0.026, this.primarySpeakerPeakRms * 0.48))
    }

    /** Umbral dinámico efectivo de APERTURA considerando el piso adaptativo de TV/fondo (`ambientFloorRms`). */
    get effectiveThresholdRms(): number {
        if (!this.enabled || this.threshold <= 0) return this.threshold
        const dynamic = Math.max(this.threshold, this.ambientFloorRms * KORE_NOISE_GATE_FLOOR_MULTIPLIER)
        return Math.min(KORE_NOISE_GATE_MAX_EFFECTIVE_RMS, Math.max(this.threshold, dynamic))
    }

    /**
     * Umbral de SOSTENIMIENTO (histéresis Schmitt-Trigger) una vez que el cliente ya abrió el gate.
     * Cuando `ambientFloorRms > 0` (motor ralentí / tráfico en poste HME sin DSP), escala sobre
     * `ambientFloorRms * 1.18` (tope `0.028` y `<= openThr * 0.82`) para cerrar limpiamente en `512 ms`
     * en lugar de quedar pegado `3.68 s` hasta `forcedTvCut`.
     */
    get sustainThresholdRms(): number {
        if (!this.enabled || this.threshold <= 0) return this.threshold
        const openThr = this.effectiveThresholdRms
        const quietSustain = Math.min(
            KORE_NOISE_GATE_MAX_SUSTAIN_RMS,
            openThr * KORE_NOISE_GATE_SUSTAIN_RATIO
        )
        const ambientSustain =
            this.ambientFloorRms > 0
                ? Math.min(
                      Math.min(KORE_NOISE_GATE_MAX_ADAPTIVE_SUSTAIN_RMS, openThr * 0.82),
                      this.ambientFloorRms * 1.18
                  )
                : 0
        return Math.max(this.threshold, quietSustain, ambientSustain)
    }

    setEnabled(enabled: boolean): void {
        this.enabled = Boolean(enabled)
        if (!this.enabled) {
            this.preRollQueue = []
            this.holdRemaining = 0
            this.attackConsecutiveChunks = 0
            this.ambientFloorRms = 0
            this.closedStationaryRms = 0
            this.farFieldCandidateRms = 0
            this.rollingOpenRms = 0
            this.sustainedFarFieldChunks = 0
            this.quietStreakChunks = 0
            this.closedStreakChunks = 0
            this.continuousOpenWithoutNearPeakChunks = 0
            this.recentOpenAvgRms = 0
            this.primarySpeakerPeakRms = 0
            this.primarySpeakerSamples = 0
        }
    }

    setThreshold(rms: number): void {
        if (Number.isFinite(rms) && rms >= 0 && rms <= 0.5) {
            this.threshold = rms
        }
    }

    /** Cierra únicamente la ventana transitoria de voz preservando `ambientFloorRms` y el perfil del hablante principal del auto actual. */
    closeTransientGate(): void {
        this.open = false
        this.holdRemaining = 0
        this.attackConsecutiveChunks = 0
        this.preRollQueue = []
        this.rollingOpenRms = 0
        this.closedStreakChunks = 0
        this.continuousOpenWithoutNearPeakChunks = 0
        this.recentOpenAvgRms = 0
        this.postSpeechSilenceChunks = 0
        this.idleKeepaliveCounter = 0
    }

    /**
     * Eleva al instante `ambientFloorRms` al nivel abierto reciente (mínimo `0.018`) y cierra
     * la ventana transitoria cuando el clasificador STT confirma que lo que suena es TV/YouTube.
     */
    lockBackgroundMediaFloor(hintRms?: number): number {
        const maxFloor = KORE_NOISE_GATE_MAX_EFFECTIVE_RMS / KORE_NOISE_GATE_FLOOR_MULTIPLIER
        const safeHint = typeof hintRms === 'number' && Number.isFinite(hintRms) && hintRms > 0 ? hintRms : 0
        const candidate = Math.max(
            0.018,
            this.ambientFloorRms,
            this.rollingOpenRms,
            this.recentOpenAvgRms,
            this.farFieldCandidateRms,
            safeHint
        )
        this.ambientFloorRms = Math.min(maxFloor, candidate)
        this.farFieldCandidateRms = Math.max(this.farFieldCandidateRms, this.ambientFloorRms)
        this.sustainedFarFieldChunks = Math.max(this.sustainedFarFieldChunks, KORE_NOISE_GATE_ADAPT_ONSET_CHUNKS)
        this.closeTransientGate()
        return this.effectiveThresholdRms
    }

    /** Abre la compuerta inmediatamente tras confirmarse un barge-in cercano del cliente. */
    primeOpenFromBargeIn(): void {
        this.open = true
        this.holdRemaining = this.holdChunks
        this.attackConsecutiveChunks = 0
        this.preRollQueue = []
        this.closedStreakChunks = 0
        this.continuousOpenWithoutNearPeakChunks = 0
    }

    reset(): void {
        this.open = false
        this.holdRemaining = 0
        this.attackConsecutiveChunks = 0
        this.preRollQueue = []
        this.ambientFloorRms = 0
        this.closedStationaryRms = 0
        this.farFieldCandidateRms = 0
        this.rollingOpenRms = 0
        this.sustainedFarFieldChunks = 0
        this.quietStreakChunks = 0
        this.closedStreakChunks = 0
        this.continuousOpenWithoutNearPeakChunks = 0
        this.recentOpenAvgRms = 0
        this.postSpeechSilenceChunks = 0
        this.idleKeepaliveCounter = 0
        this.primarySpeakerPeakRms = 0
        this.primarySpeakerSamples = 0
    }

    private getSilence(byteLength: number): ArrayBuffer {
        let buf = this.silenceCache.get(byteLength)
        if (!buf) {
            buf = new ArrayBuffer(byteLength)
            this.silenceCache.set(byteLength, buf)
        }
        return buf
    }

    private pushPreRoll(pcm: ArrayBuffer): void {
        if (this.preRollChunks <= 0) return
        this.preRollQueue.push(pcm.slice(0))
        while (this.preRollQueue.length > this.preRollChunks) {
            this.preRollQueue.shift()
        }
    }

    process(pcm: ArrayBuffer, rms: number): KoreNoiseGateResult {
        const safeRms = Number.isFinite(rms) && rms >= 0 ? rms : 0
        if (!this.enabled || this.threshold <= 0) {
            const active = safeRms >= KORE_DEFAULT_NOISE_GATE_RMS
            const speechJustEnded = this.open && !active
            this.open = active
            this.attackConsecutiveChunks = 0
            return {
                chunksToSend: [pcm],
                effectiveRms: safeRms,
                effectiveThresholdRms: this.threshold,
                ambientFloorRms: 0,
                gated: false,
                speechActive: active,
                speechJustEnded,
                forcedTvCut: false,
            }
        }

        const maxFloor = KORE_NOISE_GATE_MAX_EFFECTIVE_RMS / KORE_NOISE_GATE_FLOOR_MULTIPLIER
        const priorRolling = this.rollingOpenRms > 0 ? this.rollingOpenRms : safeRms
        // Línea base acotada al rango far-field (`maxFloor`): así un cliente cercano hablando fuerte y estable
        // (`0.055–0.120` en compresor HME o mic cercano) SIEMPRE cuenta como pico cercano y jamás dispara `forcedTvCut`,
        // mientras un televisor/YouTube plano (`0.008–0.038`) sí se recorta a los ~3.68 s.
        const farFieldBaseline = Math.min(priorRolling, maxFloor)
        const hasCrestPeak =
            safeRms >= Math.max(KORE_NOISE_GATE_MIN_CREST_PEAK_RMS, farFieldBaseline * KORE_NOISE_GATE_CREST_MULTIPLIER)

        if (safeRms < this.threshold * 0.85) {
            this.quietStreakChunks += 1
            if (this.quietStreakChunks >= KORE_NOISE_GATE_QUIET_DECAY_ONSET_CHUNKS) {
                this.sustainedFarFieldChunks = Math.max(0, this.sustainedFarFieldChunks - 2)
                this.farFieldCandidateRms *= 0.92
                const decayedFloor = this.ambientFloorRms * 0.93
                this.ambientFloorRms = decayedFloor < 0.0004 ? 0 : decayedFloor
            }
        } else {
            this.quietStreakChunks = 0
            if (hasCrestPeak) {
                // Voz humana con cresta clara: no inflar el piso gradual de TV
                this.sustainedFarFieldChunks = Math.max(0, this.sustainedFarFieldChunks - 4)
            } else if (this.open && safeRms <= 0.040) {
                const clampedSample = Math.min(safeRms, maxFloor)
                if (this.farFieldCandidateRms === 0) {
                    this.farFieldCandidateRms = clampedSample
                } else {
                    const alpha = clampedSample > this.farFieldCandidateRms ? 0.16 : 0.03
                    this.farFieldCandidateRms = this.farFieldCandidateRms * (1 - alpha) + clampedSample * alpha
                }
                this.sustainedFarFieldChunks = Math.min(600, this.sustainedFarFieldChunks + 1)
                if (this.sustainedFarFieldChunks >= KORE_NOISE_GATE_ADAPT_ONSET_CHUNKS) {
                    this.ambientFloorRms = Math.min(
                        maxFloor,
                        this.ambientFloorRms === 0
                            ? this.farFieldCandidateRms * 0.65
                            : this.ambientFloorRms * 0.85 + this.farFieldCandidateRms * 0.15
                    )
                }
            }
        }

        const openThreshold = this.effectiveThresholdRms
        const sustainThreshold = this.sustainThresholdRms
        const activeThreshold = this.open ? sustainThreshold : openThreshold

        // Confirmación de ataque desde cerrado (`attackChunks = 2` = 64 ms): bloquea clics/hiss de 1 bloque (32 ms)
        // que antes abrían turnos fantasma de 2.34 s en Gemini Live, preservando 100% del inicio en `preRollQueue`.
        if (!this.open && safeRms >= openThreshold && this.attackChunks > 1) {
            this.attackConsecutiveChunks += 1
            if (this.attackConsecutiveChunks < this.attackChunks) {
                this.pushPreRoll(pcm)
                let pendingSilence: ArrayBuffer[] = []
                if (this.postSpeechSilenceChunks > 0) {
                    this.postSpeechSilenceChunks -= 1
                    pendingSilence = [this.getSilence(pcm.byteLength)]
                }
                return {
                    chunksToSend: pendingSilence,
                    effectiveRms: 0,
                    effectiveThresholdRms: openThreshold,
                    ambientFloorRms: this.ambientFloorRms,
                    gated: true,
                    speechActive: false,
                    speechJustEnded: false,
                    forcedTvCut: false,
                }
            }
        }

        const wouldStayOpen = safeRms >= activeThreshold || (this.open && this.holdRemaining > 0)

        if (wouldStayOpen) {
            this.closedStreakChunks = 0
            this.attackConsecutiveChunks = 0
            const rollSample = hasCrestPeak ? Math.min(safeRms, priorRolling * 1.35) : safeRms
            if (this.rollingOpenRms === 0) {
                this.rollingOpenRms = rollSample
            } else {
                const rollAlpha = rollSample < this.rollingOpenRms ? 0.24 : 0.10
                this.rollingOpenRms = this.rollingOpenRms * (1 - rollAlpha) + rollSample * rollAlpha
            }
            if (safeRms >= this.threshold * 0.85 && !hasCrestPeak) {
                const cappedOpen = Math.min(safeRms, maxFloor)
                this.recentOpenAvgRms =
                    this.recentOpenAvgRms === 0
                        ? cappedOpen
                        : this.recentOpenAvgRms * 0.92 + cappedOpen * 0.08
            }

            if (hasCrestPeak) {
                this.continuousOpenWithoutNearPeakChunks = 0
            } else if (safeRms >= activeThreshold) {
                // Solo acumula watchdog sobre energía continua activa (nunca durante silencios de hangover)
                this.continuousOpenWithoutNearPeakChunks += 1
            }

            if (this.continuousOpenWithoutNearPeakChunks >= this.maxContinuousOpenChunks) {
                const anchorRms = Math.min(
                    maxFloor,
                    Math.max(this.ambientFloorRms, this.rollingOpenRms, this.recentOpenAvgRms, this.farFieldCandidateRms)
                )
                this.ambientFloorRms = Math.max(0.018, anchorRms)
                this.farFieldCandidateRms = Math.max(this.farFieldCandidateRms, this.ambientFloorRms)
                this.sustainedFarFieldChunks = Math.max(this.sustainedFarFieldChunks, KORE_NOISE_GATE_ADAPT_ONSET_CHUNKS)
                this.open = false
                this.holdRemaining = 0
                this.attackConsecutiveChunks = 0
                this.rollingOpenRms = 0
                this.continuousOpenWithoutNearPeakChunks = 0
                this.recentOpenAvgRms = 0
                this.preRollQueue = []
                return {
                    chunksToSend: [this.getSilence(pcm.byteLength)],
                    effectiveRms: 0,
                    effectiveThresholdRms: this.effectiveThresholdRms,
                    ambientFloorRms: this.ambientFloorRms,
                    gated: true,
                    speechActive: false,
                    speechJustEnded: true,
                    forcedTvCut: true,
                }
            }
        }

        if (safeRms >= activeThreshold) {
            const chunksToSend = !this.open && this.preRollQueue.length > 0 ? [...this.preRollQueue, pcm] : [pcm]
            this.preRollQueue = []
            this.open = true
            this.attackConsecutiveChunks = 0
            this.postSpeechSilenceChunks = 0
            this.idleKeepaliveCounter = 0
            this.holdRemaining = this.holdChunks
            return {
                chunksToSend,
                effectiveRms: safeRms,
                effectiveThresholdRms: openThreshold,
                ambientFloorRms: this.ambientFloorRms,
                gated: false,
                speechActive: true,
                speechJustEnded: false,
                forcedTvCut: false,
            }
        }

        if (this.open && this.holdRemaining > 0) {
            this.holdRemaining -= 1
            return {
                chunksToSend: [pcm],
                effectiveRms: safeRms,
                effectiveThresholdRms: openThreshold,
                ambientFloorRms: this.ambientFloorRms,
                gated: false,
                speechActive: true,
                speechJustEnded: false,
                forcedTvCut: false,
            }
        }

        const speechJustEnded = this.open
        this.open = false
        this.attackConsecutiveChunks = 0
        this.rollingOpenRms = 0
        this.continuousOpenWithoutNearPeakChunks = 0
        this.recentOpenAvgRms = 0
        this.closedStreakChunks += 1
        if (this.closedStationaryRms === 0) {
            this.closedStationaryRms = safeRms
        } else {
            const stAlpha = safeRms < this.closedStationaryRms ? 0.14 : 0.05
            this.closedStationaryRms = this.closedStationaryRms * (1 - stAlpha) + safeRms * stAlpha
        }
        if (this.closedStreakChunks >= KORE_NOISE_GATE_CLOSED_DECAY_ONSET_CHUNKS) {
            // Objetivo estacionario único (`closedStationaryRms * 0.85`): relaja hacia abajo al callarse TV/ruido
            // y converge suavemente hacia arriba ante hiss constante de ventilador o Behringer sin DSP.
            const stationaryTarget =
                this.closedStationaryRms >= this.threshold * 0.55
                    ? Math.min(maxFloor, this.closedStationaryRms * 0.85)
                    : 0
            if (stationaryTarget < this.ambientFloorRms) {
                const nextFloor = this.ambientFloorRms * 0.92 + stationaryTarget * 0.08
                this.ambientFloorRms = nextFloor < this.threshold * 0.65 ? 0 : nextFloor
                this.farFieldCandidateRms = Math.min(this.farFieldCandidateRms, Math.max(safeRms, this.ambientFloorRms))
                if (this.ambientFloorRms === 0) {
                    this.sustainedFarFieldChunks = 0
                }
            } else if (stationaryTarget > this.ambientFloorRms) {
                this.ambientFloorRms = this.ambientFloorRms * 0.94 + stationaryTarget * 0.06
            }
        }
        this.pushPreRoll(pcm)
        if (speechJustEnded) {
            // 38 chunks * 32 ms = 1,216 ms de cola silenciosa exacta para cerrar VAD servidor (750–1,150 ms) y luego 0 chunks en reposo
            this.postSpeechSilenceChunks = 38
            this.idleKeepaliveCounter = 0
        }
        let idleChunksToSend: ArrayBuffer[] = []
        if (this.postSpeechSilenceChunks > 0) {
            this.postSpeechSilenceChunks -= 1
            idleChunksToSend = [this.getSilence(pcm.byteLength)]
        } else {
            this.idleKeepaliveCounter += 1
            if (this.idleKeepaliveCounter >= 450) {
                this.idleKeepaliveCounter = 0
                idleChunksToSend = [this.getSilence(pcm.byteLength)]
            }
        }
        return {
            chunksToSend: idleChunksToSend,
            effectiveRms: 0,
            effectiveThresholdRms: this.effectiveThresholdRms,
            ambientFloorRms: this.ambientFloorRms,
            gated: true,
            speechActive: false,
            speechJustEnded,
            forcedTvCut: false,
        }
    }
}

export interface KoreCashierVadStep {
    speaking: boolean
    changed: boolean
    rms: number
}

/**
 * Detector determinista de actividad de voz (VAD) para el canal dedicado de cajera:
 * exige `RMS >= 0.022` sostenido por `>= 100 ms` antes de activar `speaking = true`, y mantiene
 * `600 ms` de hangover al caer debajo del umbral para no truncar finales de frase.
 */
export class KoreCashierVadTracker {
    private threshold: number
    private minSpeechMs: number
    private hangoverMs: number
    private sustainedAboveMs = 0
    private hangoverRemainingMs = 0
    private speaking = false

    constructor(opts?: { threshold?: number; minSpeechMs?: number; hangoverMs?: number }) {
        this.threshold =
            typeof opts?.threshold === 'number' && Number.isFinite(opts.threshold) && opts.threshold > 0
                ? opts.threshold
                : KORE_CASHIER_VAD_RMS_THRESHOLD
        this.minSpeechMs =
            typeof opts?.minSpeechMs === 'number' && Number.isFinite(opts.minSpeechMs) && opts.minSpeechMs >= 0
                ? opts.minSpeechMs
                : KORE_CASHIER_VAD_MIN_SPEECH_MS
        this.hangoverMs =
            typeof opts?.hangoverMs === 'number' && Number.isFinite(opts.hangoverMs) && opts.hangoverMs >= 0
                ? opts.hangoverMs
                : KORE_CASHIER_VAD_HANGOVER_MS
    }

    get isSpeaking(): boolean {
        return this.speaking
    }

    reset(): void {
        this.sustainedAboveMs = 0
        this.hangoverRemainingMs = 0
        this.speaking = false
    }

    process(rms: number, chunkDurationMs = (KORE_CHUNK_SAMPLES / KORE_INPUT_SAMPLE_RATE) * 1000): KoreCashierVadStep {
        const safeRms = Number.isFinite(rms) && rms >= 0 ? rms : 0
        const dt = Number.isFinite(chunkDurationMs) && chunkDurationMs > 0 ? chunkDurationMs : 32

        if (safeRms >= this.threshold) {
            this.sustainedAboveMs += dt
            if (!this.speaking) {
                if (this.sustainedAboveMs >= this.minSpeechMs) {
                    this.speaking = true
                    this.hangoverRemainingMs = this.hangoverMs
                    return { speaking: true, changed: true, rms: safeRms }
                }
                return { speaking: false, changed: false, rms: safeRms }
            }
            this.hangoverRemainingMs = this.hangoverMs
            return { speaking: true, changed: false, rms: safeRms }
        }

        this.sustainedAboveMs = 0
        if (this.speaking) {
            this.hangoverRemainingMs = Math.max(0, this.hangoverRemainingMs - dt)
            if (this.hangoverRemainingMs <= 0) {
                this.speaking = false
                return { speaking: false, changed: true, rms: safeRms }
            }
            return { speaking: true, changed: false, rms: safeRms }
        }

        return { speaking: false, changed: false, rms: safeRms }
    }
}

export type KoreCashierMonitorMode = 'device' | 'stereo_right'

export interface KoreCashierChannelMonitorOptions {
    mode: KoreCashierMonitorMode
    /** ID del micrófono secundario de cajera cuando `mode === 'device'`. */
    cashierDeviceId?: string
    /** ID del micrófono primario para impedir duplicar el audio si ambos apuntan al mismo dispositivo. */
    primaryDeviceId?: string | null
    /** AudioContext compartido de la sesión viva (necesario cuando `mode === 'device'` o se adjunta `stereoStream`). */
    ctx?: AudioContext
    /** Stream estéreo opcional si se desea abrir un nodo `channelMode: 'right'` independiente sobre `inputs[0][1]`. */
    stereoStream?: MediaStream | null
    /** Indica si el canal derecho ya está mezclado en el stream primario (`false` cuando primario usa `'left'` y `stereoStream` extrae `'right'`). */
    rightAlreadyMixed?: boolean
    threshold?: number
    minSpeechMs?: number
    hangoverMs?: number
    onCashierVoiceState?: (speaking: boolean, rms: number) => void
    /** Recibe bloques PCM16 16 kHz únicamente cuando provienen de un micrófono separado (`!isSameDevice`). */
    onCashierPcmChunk?: (pcm: ArrayBuffer, rms: number) => void
}

const MAX_CASHIER_PREROLL_CHUNKS = 4
const MAX_CASHIER_PENDING_MIX_CHUNKS = 10

/**
 * Monitor del canal secundario de cajera (micrófono dedicado en PC/tienda o Canal 2 `Right` de interfaz USB estéreo):
 * - Detecta voz sostenida (`RMS >= 0.028` por `>= 128 ms`, `600 ms` hangover) y dispara `onCashierVoiceState` automáticamente.
 * - En modo `'device'`, usa `autoGainControl: false` para evitar falsos takeovers por ruido de cocina y detiene/aborta el stream
 *   si el dispositivo abierto (p. ej. `'default'`) resuelve al mismo `primaryDeviceId` del cliente.
 * - En modo `'stereo_right'` con `stereoStream`, abre el worklet en `channelCountMode: 'max'` + `channelInterpretation: 'discrete'`
 *   (ignorando entradas mono `inputChannels < 2`) y emite el PCM16 aislado del canal derecho para transcripción continua (`role: 'cashier'`).
 */
export class KoreCashierChannelMonitor {
    private opts: KoreCashierChannelMonitorOptions
    private vad: KoreCashierVadTracker
    private stream: MediaStream | null = null
    private sourceNode: MediaStreamAudioSourceNode | null = null
    private workletNode: AudioWorkletNode | null = null
    private sinkNode: GainNode | null = null
    private preRollQueue: ArrayBuffer[] = []
    private pendingMixQueue: ArrayBuffer[] = []
    private duplicateDevice = false
    private stopped = false

    constructor(opts: KoreCashierChannelMonitorOptions) {
        this.opts = opts
        const devId = (opts.cashierDeviceId ?? '').trim()
        if (opts.mode === 'device' && devId && opts.primaryDeviceId && devId === opts.primaryDeviceId) {
            this.duplicateDevice = true
        }
        this.vad = new KoreCashierVadTracker({
            threshold: opts.threshold,
            minSpeechMs: opts.minSpeechMs,
            hangoverMs: opts.hangoverMs,
        })
    }

    get isSpeaking(): boolean {
        return this.vad.isSpeaking
    }

    get isDuplicateDevice(): boolean {
        return this.duplicateDevice
    }

    get pendingMixChunksCount(): number {
        return this.pendingMixQueue.length
    }

    /** `true` cuando este monitor corre su propio worklet sobre `stereoStream` (evita doble conteo VAD desde `handleMicChunk`). */
    get managesOwnStereoStream(): boolean {
        return this.opts.mode === 'stereo_right' && Boolean(this.opts.ctx && this.opts.stereoStream)
    }

    /** Inicia la captura secundaria si `mode === 'device'` o si se pasa un `stereoStream` explícito. */
    async start(): Promise<void> {
        this.stopped = false
        this.vad.reset()
        this.preRollQueue = []
        this.pendingMixQueue = []

        if (this.opts.mode === 'stereo_right') {
            if (this.opts.ctx && this.opts.stereoStream) {
                // Con `stereoStream` dedicado y worklet primario en `'left'`, el canal derecho NO está duplicado salvo indicación explícita
                this.duplicateDevice = this.opts.rightAlreadyMixed === true
                await loadKoreCaptureWorklet(this.opts.ctx)
                if (this.stopped) return
                const source = this.opts.ctx.createMediaStreamSource(this.opts.stereoStream)
                const node = new AudioWorkletNode(this.opts.ctx, KORE_CAPTURE_PROCESSOR, {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    outputChannelCount: [1],
                    channelCountMode: 'max',
                    channelInterpretation: 'discrete',
                    processorOptions: {
                        targetRate: KORE_INPUT_SAMPLE_RATE,
                        chunkSamples: KORE_CHUNK_SAMPLES,
                        channelMode: 'right',
                    },
                })
                const sink = this.opts.ctx.createGain()
                sink.gain.value = 0
                node.port.onmessage = (ev: MessageEvent<Partial<KoreCaptureChunkPayload>>) => {
                    if (this.stopped || !ev.data || !(ev.data.pcm instanceof ArrayBuffer)) return
                    if (typeof ev.data.inputChannels === 'number' && ev.data.inputChannels < 2) {
                        // Windows entregó 1 canal mono: jamás disparar takeover de cajera con la voz del cliente
                        return
                    }
                    const rms = typeof ev.data.rms === 'number' ? ev.data.rms : 0
                    if (this.duplicateDevice) {
                        const samples = Math.max(1, Math.floor(ev.data.pcm.byteLength / 2))
                        const durationMs = (samples / KORE_INPUT_SAMPLE_RATE) * 1000
                        this.feedRightChannelRms(rms, durationMs)
                    } else {
                        this.ingestDeviceChunk(ev.data.pcm, rms)
                    }
                }
                source.connect(node)
                node.connect(sink)
                sink.connect(this.opts.ctx.destination)
                this.sourceNode = source
                this.workletNode = node
                this.sinkNode = sink
            } else {
                this.duplicateDevice = true // Sin stereoStream dedicado, solo consume RMS vía `feedRightChannelRms`
            }
            return
        }

        const deviceId = (this.opts.cashierDeviceId ?? '').trim()
        if (!deviceId) return
        if (this.opts.primaryDeviceId && this.opts.primaryDeviceId === deviceId) {
            this.duplicateDevice = true
            return
        }
        if (!this.opts.ctx) return
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
            throw new Error('MEDIA_DEVICES_UNSUPPORTED')
        }

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                deviceId: { exact: deviceId },
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: false,
                channelCount: 1,
            },
        })
        if (this.stopped) {
            stream.getTracks().forEach(t => t.stop())
            return
        }
        const openedTrackId = stream.getAudioTracks()[0]?.getSettings?.()?.deviceId ?? null
        this.duplicateDevice = Boolean(this.opts.primaryDeviceId && openedTrackId && openedTrackId === this.opts.primaryDeviceId)
        if (this.duplicateDevice) {
            // El dispositivo elegido (ej. `'default'`) resolvió al mismo mic primario del cliente: abortar para evitar falsos takeovers
            stream.getTracks().forEach(t => t.stop())
            return
        }
        this.stream = stream

        await loadKoreCaptureWorklet(this.opts.ctx)
        if (this.stopped) {
            stream.getTracks().forEach(t => t.stop())
            this.stream = null
            return
        }

        const source = this.opts.ctx.createMediaStreamSource(stream)
        const node = new AudioWorkletNode(this.opts.ctx, KORE_CAPTURE_PROCESSOR, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 1,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
            processorOptions: { targetRate: KORE_INPUT_SAMPLE_RATE, chunkSamples: KORE_CHUNK_SAMPLES },
        })
        const sink = this.opts.ctx.createGain()
        sink.gain.value = 0
        node.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
            if (this.stopped || !ev.data || !(ev.data.pcm instanceof ArrayBuffer)) return
            this.ingestDeviceChunk(ev.data.pcm, ev.data.rms)
        }
        source.connect(node)
        node.connect(sink)
        sink.connect(this.opts.ctx.destination)
        this.sourceNode = source
        this.workletNode = node
        this.sinkNode = sink
    }

    /** Procesa RMS del Canal 2 (`Right`, `inputs[0][1]`) reportado por una interfaz USB estéreo. */
    feedRightChannelRms(rms: number, chunkDurationMs = (KORE_CHUNK_SAMPLES / KORE_INPUT_SAMPLE_RATE) * 1000): KoreCashierVadStep {
        const step = this.vad.process(rms, chunkDurationMs)
        if (step.changed) {
            this.opts.onCashierVoiceState?.(step.speaking, step.rms)
        }
        return step
    }

    /** Inyecta un bloque PCM16 16 kHz proveniente del micrófono secundario de cajera (usable directo en pruebas). */
    ingestDeviceChunk(pcm: ArrayBuffer, rms: number): KoreCashierVadStep {
        if (this.duplicateDevice && this.opts.mode === 'device') {
            // Jamás disparar `onCashierVoiceState` ni encolar PCM si el mic secundario es el mismo dispositivo del cliente
            this.preRollQueue = []
            return { speaking: false, changed: false, rms: 0 }
        }
        const samples = Math.max(1, Math.floor(pcm.byteLength / 2))
        const durationMs = (samples / KORE_INPUT_SAMPLE_RATE) * 1000
        const wasSpeaking = this.vad.isSpeaking
        const step = this.vad.process(rms, durationMs)

        if (step.changed) {
            this.opts.onCashierVoiceState?.(step.speaking, step.rms)
        }

        if (this.duplicateDevice) {
            this.preRollQueue = []
            return step
        }

        if (step.speaking) {
            if (!wasSpeaking && this.preRollQueue.length > 0) {
                for (const pre of this.preRollQueue) {
                    this.enqueueCashierPcm(pre, step.rms)
                }
                this.preRollQueue = []
            }
            this.enqueueCashierPcm(pcm, step.rms)
        } else if (rms >= (this.opts.threshold ?? KORE_CASHIER_VAD_RMS_THRESHOLD)) {
            this.preRollQueue.push(pcm.slice(0))
            if (this.preRollQueue.length > MAX_CASHIER_PREROLL_CHUNKS) {
                this.preRollQueue.shift()
            }
        } else {
            this.preRollQueue = []
        }

        return step
    }

    private enqueueCashierPcm(pcm: ArrayBuffer, rms: number): void {
        const copy = pcm.slice(0)
        this.pendingMixQueue.push(copy)
        if (this.pendingMixQueue.length > MAX_CASHIER_PENDING_MIX_CHUNKS) {
            this.pendingMixQueue.shift()
        }
        this.opts.onCashierPcmChunk?.(copy, rms)
    }

    /** Extrae el siguiente bloque PCM16 16 kHz pendiente para mezclarlo con el reloj del mic primario. */
    popPendingPcm(): ArrayBuffer | null {
        return this.pendingMixQueue.shift() ?? null
    }

    /** Vacía la cola de mezcla (p. ej. cuando el mic primario está en pausa y se envía directo por `onCashierPcmChunk`). */
    clearPendingPcm(): void {
        this.pendingMixQueue = []
    }

    stop(): void {
        this.stopped = true
        const wasSpeaking = this.vad.isSpeaking
        this.vad.reset()
        this.preRollQueue = []
        this.pendingMixQueue = []
        if (this.workletNode) {
            this.workletNode.port.onmessage = null
            try { this.workletNode.disconnect() } catch { /* noop */ }
            this.workletNode = null
        }
        if (this.sourceNode) {
            try { this.sourceNode.disconnect() } catch { /* noop */ }
            this.sourceNode = null
        }
        if (this.sinkNode) {
            try { this.sinkNode.disconnect() } catch { /* noop */ }
            this.sinkNode = null
        }
        if (this.stream) {
            this.stream.getTracks().forEach(t => t.stop())
            this.stream = null
        }
        if (wasSpeaking) {
            this.opts.onCashierVoiceState?.(false, 0)
        }
    }
}

export interface KoreSerialInputSignals {
    clearToSend?: boolean
    dataSetReady?: boolean
    ringIndicator?: boolean
    dataCarrierDetect?: boolean
}

export interface KoreSerialPortLike {
    open(options: { baudRate: number }): Promise<void>
    close(): Promise<void>
    setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>
    getSignals(): Promise<KoreSerialInputSignals>
}

export type KoreHeadsetSignalOrigin = 'serial_cts' | 'hid_key'

export interface KoreHeadsetSignalMonitorOptions {
    /** Código/tecla HID para disparo físico o respaldo de teclado (por defecto `'F9'`). */
    shortcutKey?: string
    /** Invierte la lectura lógica de `CTS` (`J1,2 /A1 Talk`) para adaptadores TTL sin inversor EIA-232. */
    invertCts?: boolean
    /** Invierte la lectura lógica de `DSR` (`J1,3–4 Relay 1` presencia de auto). */
    invertDsr?: boolean
    pollIntervalMs?: number
    vehicleArriveDebounceMs?: number
    vehicleDepartDebounceMs?: number
    onHeadsetTalkChange?: (active: boolean, origin: KoreHeadsetSignalOrigin) => void
    onVehiclePresenceChange?: (present: boolean) => void
    onSerialStatusChange?: (connected: boolean, errorMessage?: string) => void
}

/** Verifica si el navegador actual expone Web Serial API (`navigator.serial`, Chrome/Edge en contexto seguro). */
export function isKoreWebSerialSupported(): boolean {
    if (typeof navigator === 'undefined') return false
    const nav = navigator as unknown as { serial?: { requestPort?: unknown } }
    return Boolean(nav.serial && typeof nav.serial.requestPort === 'function')
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
    if (!target || typeof target !== 'object') return false
    const el = target as { tagName?: unknown; isContentEditable?: unknown }
    if (el.isContentEditable === true) return true
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/**
 * Puente físico ligero para el conector `J1` de la estación base `HME EOS|HD`:
 * - **Web Serial (`navigator.serial`)**: sondea `getSignals()` cada 15 ms leyendo `clearToSend` (`J1,2 /A1 Talk`)
 *   para silenciar a Kore en `<15 ms` al hablar la cajera, y `dataSetReady` (`J1,3–4 Relay 1`) con debounce
 *   de llegada (`400 ms`) y salida (`1500 ms`) de vehículo.
 * - **Teclado / Pedal USB HID (`F9`)**: detecta cierre de contacto mapeado a `F9` (o pulsación de respaldo)
 *   siempre que el foco no esté en un `input`/`textarea`/`select`.
 */
export class KoreHeadsetSignalMonitor {
    private opts: KoreHeadsetSignalMonitorOptions
    private port: KoreSerialPortLike | null = null
    private pollTimer: ReturnType<typeof setInterval> | null = null
    private pollInFlight = false
    private stopped = false
    private consecutivePollErrors = 0
    private serialTalkActive = false
    private keyTalkActive = false
    private combinedTalkActive = false
    private vehiclePresent: boolean | null = null
    private vehicleCandidate: boolean | null = null
    private vehicleCandidateSinceMs = 0
    private keyTarget: EventTarget | null = null
    private boundKeyDown: ((ev: Event) => void) | null = null
    private boundKeyUp: ((ev: Event) => void) | null = null
    private boundBlur: (() => void) | null = null

    constructor(opts?: KoreHeadsetSignalMonitorOptions) {
        this.opts = opts ?? {}
    }

    get isSerialConnected(): boolean {
        return this.port !== null
    }

    get isHeadsetTalkActive(): boolean {
        return this.combinedTalkActive
    }

    get isVehiclePresent(): boolean {
        return this.vehiclePresent === true
    }

    private get shortcutKey(): string {
        return this.opts.shortcutKey || 'F9'
    }

    private updateCombinedTalk(origin: KoreHeadsetSignalOrigin): void {
        const next = this.serialTalkActive || this.keyTalkActive
        if (next === this.combinedTalkActive) return
        this.combinedTalkActive = next
        this.opts.onHeadsetTalkChange?.(next, origin)
    }

    /** Adjunta escuchas de teclado/HID (`F9` por defecto) sobre `window` o el `EventTarget` indicado. */
    attachKeyboard(target?: EventTarget | null): void {
        this.stopped = false
        this.detachKeyboard()
        const tgt = target ?? (typeof window !== 'undefined' ? window : null)
        if (!tgt || typeof tgt.addEventListener !== 'function') return

        this.boundKeyDown = (rawEv: Event) => {
            const ev = rawEv as KeyboardEvent
            if (ev.key !== this.shortcutKey && ev.code !== this.shortcutKey) return
            if (isEditableKeyboardTarget(ev.target)) return
            if (typeof ev.preventDefault === 'function') ev.preventDefault()
            if (ev.repeat) return
            this.keyTalkActive = true
            this.updateCombinedTalk('hid_key')
        }

        this.boundKeyUp = (rawEv: Event) => {
            const ev = rawEv as KeyboardEvent
            if (ev.key !== this.shortcutKey && ev.code !== this.shortcutKey) return
            if (!this.keyTalkActive) return
            if (typeof ev.preventDefault === 'function') ev.preventDefault()
            this.keyTalkActive = false
            this.updateCombinedTalk('hid_key')
        }

        this.boundBlur = () => {
            if (!this.keyTalkActive) return
            this.keyTalkActive = false
            this.updateCombinedTalk('hid_key')
        }

        tgt.addEventListener('keydown', this.boundKeyDown)
        tgt.addEventListener('keyup', this.boundKeyUp)
        tgt.addEventListener('blur', this.boundBlur)
        this.keyTarget = tgt
    }

    detachKeyboard(): void {
        if (this.keyTarget) {
            if (this.boundKeyDown) this.keyTarget.removeEventListener('keydown', this.boundKeyDown)
            if (this.boundKeyUp) this.keyTarget.removeEventListener('keyup', this.boundKeyUp)
            if (this.boundBlur) this.keyTarget.removeEventListener('blur', this.boundBlur)
        }
        this.keyTarget = null
        this.boundKeyDown = null
        this.boundKeyUp = null
        this.boundBlur = null
        if (this.keyTalkActive) {
            this.keyTalkActive = false
            this.updateCombinedTalk('hid_key')
        }
    }

    /** Abre un puerto Web Serial (o usa `portOverride` en pruebas) e inicia el sondeo de `CTS` y `DSR`. */
    async connectSerialPort(portOverride?: KoreSerialPortLike): Promise<void> {
        this.stopped = false
        await this.disconnectSerialPort()
        let selectedPort = portOverride ?? null
        if (!selectedPort) {
            if (!isKoreWebSerialSupported()) {
                throw new Error('WEB_SERIAL_UNSUPPORTED')
            }
            const nav = navigator as unknown as { serial: { requestPort: () => Promise<KoreSerialPortLike> } }
            selectedPort = await nav.serial.requestPort()
        }
        if (this.stopped) return
        await selectedPort.open({ baudRate: 9600 })
        if (this.stopped) {
            try { await selectedPort.close() } catch { /* noop */ }
            return
        }
        if (typeof selectedPort.setSignals === 'function') {
            await selectedPort.setSignals({ dataTerminalReady: true, requestToSend: true }).catch(() => {
                /* algunos adaptadores virtuales omiten setSignals */
            })
        }
        if (this.stopped) {
            try { await selectedPort.close() } catch { /* noop */ }
            return
        }
        this.port = selectedPort
        this.consecutivePollErrors = 0
        this.vehiclePresent = null
        this.vehicleCandidate = null
        this.vehicleCandidateSinceMs = 0
        this.opts.onSerialStatusChange?.(true)

        const intervalMs = Math.max(8, this.opts.pollIntervalMs ?? KORE_SERIAL_POLL_MS)
        await this.pollSerialOnce(Date.now())
        if (this.stopped || !this.port) return
        this.pollTimer = setInterval(() => {
            void this.pollSerialOnce(Date.now())
        }, intervalMs)
    }

    /** Intenta reconectar silenciosamente un puerto Web Serial ya autorizado (`navigator.serial.getPorts()`) sin gesto del usuario. */
    async tryAutoReconnectSerialPort(): Promise<boolean> {
        if (this.port) return true
        if (typeof navigator === 'undefined') return false
        const nav = navigator as unknown as { serial?: { getPorts?: () => Promise<KoreSerialPortLike[]> } }
        if (!nav.serial || typeof nav.serial.getPorts !== 'function') return false
        try {
            const ports = await nav.serial.getPorts()
            if (!Array.isArray(ports) || ports.length === 0) return false
            await this.connectSerialPort(ports[0])
            return true
        } catch {
            return false
        }
    }

    /** Ejecuta una lectura puntual de `getSignals()` (expuesta también para simulación determinista con reloj). */
    async pollSerialOnce(nowMs = Date.now()): Promise<void> {
        if (this.stopped || !this.port || this.pollInFlight) return
        this.pollInFlight = true
        try {
            const sig = await this.port.getSignals()
            if (this.stopped || !this.port) return
            this.consecutivePollErrors = 0
            this.applySerialSignals(sig, nowMs)
        } catch (e) {
            this.consecutivePollErrors += 1
            if (this.consecutivePollErrors >= 3) {
                const msg = e instanceof Error ? e.message : String(e)
                await this.disconnectSerialPort(msg)
            }
        } finally {
            this.pollInFlight = false
        }
    }

    /** Procesa directamente una muestra de señales `CTS`/`DSR` con reloj explícito (`nowMs`). */
    applySerialSignals(sig: KoreSerialInputSignals, nowMs = Date.now()): void {
        const rawCts = Boolean(sig.clearToSend)
        const talkActive = this.opts.invertCts ? !rawCts : rawCts
        if (talkActive !== this.serialTalkActive) {
            this.serialTalkActive = talkActive
            this.updateCombinedTalk('serial_cts')
        }

        if (typeof sig.dataSetReady === 'boolean') {
            const rawDsr = Boolean(sig.dataSetReady)
            const presentSample = this.opts.invertDsr ? !rawDsr : rawDsr
            if (this.vehiclePresent === null) {
                this.vehiclePresent = presentSample
                this.vehicleCandidate = null
                this.vehicleCandidateSinceMs = 0
                this.opts.onVehiclePresenceChange?.(presentSample)
                return
            }
            if (presentSample === this.vehiclePresent) {
                this.vehicleCandidate = null
                this.vehicleCandidateSinceMs = 0
                return
            }
            if (this.vehicleCandidate !== presentSample) {
                this.vehicleCandidate = presentSample
                this.vehicleCandidateSinceMs = nowMs
                return
            }
            const requiredMs = presentSample
                ? (this.opts.vehicleArriveDebounceMs ?? KORE_VEHICLE_ARRIVE_DEBOUNCE_MS)
                : (this.opts.vehicleDepartDebounceMs ?? KORE_VEHICLE_DEPART_DEBOUNCE_MS)
            if (nowMs - this.vehicleCandidateSinceMs >= requiredMs) {
                this.vehiclePresent = presentSample
                this.vehicleCandidate = null
                this.vehicleCandidateSinceMs = 0
                this.opts.onVehiclePresenceChange?.(presentSample)
            }
        }
    }

    async disconnectSerialPort(errorMessage?: string): Promise<void> {
        if (this.pollTimer !== null) {
            clearInterval(this.pollTimer)
            this.pollTimer = null
        }
        const activePort = this.port
        this.port = null
        const hadSerialTalk = this.serialTalkActive
        this.serialTalkActive = false
        this.vehiclePresent = null
        this.vehicleCandidate = null
        this.vehicleCandidateSinceMs = 0
        if (hadSerialTalk) {
            this.updateCombinedTalk('serial_cts')
        }
        if (activePort) {
            try { await activePort.close() } catch { /* noop */ }
            this.opts.onSerialStatusChange?.(false, errorMessage)
        }
    }

    /** Limpieza total síncrona/asíncrona al desmontar el simulador. */
    stop(): void {
        this.stopped = true
        this.detachKeyboard()
        void this.disconnectSerialPort()
    }
}

export interface KoreLatencyStats {
    lastMs: number | null
    avgLatencyMs: number | null
    p95LatencyMs: number | null
    turnCount: number
}

/** Calcula promedio y percentil 95 (nearest-rank) de latencias de turno en milisegundos enteros. */
export function computeKoreLatencyStats(samplesMs: number[]): KoreLatencyStats {
    const clean = samplesMs
        .filter(n => typeof n === 'number' && Number.isFinite(n) && n > 0)
        .map(n => Math.round(n))
    if (clean.length === 0) {
        return { lastMs: null, avgLatencyMs: null, p95LatencyMs: null, turnCount: 0 }
    }
    const sum = clean.reduce((acc, v) => acc + v, 0)
    const sorted = [...clean].sort((a, b) => a - b)
    const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))
    return {
        lastMs: clean[clean.length - 1],
        avgLatencyMs: Math.round(sum / clean.length),
        p95LatencyMs: sorted[p95Idx],
        turnCount: clean.length,
    }
}
