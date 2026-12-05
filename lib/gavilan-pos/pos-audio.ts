/**
 * @module lib/gavilan-pos/pos-audio
 * @description Motor de audio táctil de latencia cero (Web Audio API) para terminales Gavilan POS:
 *              tonos suaves tipo Toast/iPad al pulsar el teclado numérico de PIN, agregar platillos,
 *              confirmar autenticación/cobro o alertar PIN inválido en bocinas Android (`rockchip-es8388`).
 *
 * @businessRules
 * - Usa un único `AudioContext` persistente reutilizable (cero fugas de memoria y latencia <10 ms).
 * - Seguro ante entornos SSR, permisos restringidos o dispositivos sin audio (fallo silencioso controlado).
 * - Tonos limpios, cortos y profesionales pensados para mostrador real sin resultar estridentes.
 *
 * @dataFlow
 * - Invocado directamente en eventos `onPointerDown` / `onClick` desde `TimeClockModal`, `CashierRegister`
 *   y `app/gavilan-pos/terminal/page.tsx`.
 *
 * @notes
 * - En Android WebView (`YF_031B`), `STREAM_MUSIC` suele estar activo incluso cuando `sound_effects_enabled=0`;
 *   Web Audio API garantiza sonido inmediato y consistente en cualquier tableta POS sin depender de ajustes del SO.
 */

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null
    try {
        const AudioCtxCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        if (!AudioCtxCtor) return null
        if (!sharedAudioCtx) {
            sharedAudioCtx = new AudioCtxCtor()
        }
        if (sharedAudioCtx.state === 'suspended') {
            void sharedAudioCtx.resume().catch(() => {})
        }
        return sharedAudioCtx
    } catch {
        return null
    }
}

function playEnvelopeTone(params: {
    startHz: number
    endHz: number
    durationSec: number
    gainPeak: number
    type?: OscillatorType
    delaySec?: number
}): void {
    const ctx = getAudioContext()
    if (!ctx) return
    try {
        const t0 = ctx.currentTime + (params.delaySec ?? 0)
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = params.type ?? 'sine'
        osc.frequency.setValueAtTime(params.startHz, t0)
        if (params.endHz !== params.startHz) {
            osc.frequency.exponentialRampToValueAtTime(Math.max(40, params.endHz), t0 + params.durationSec)
        }
        gain.gain.setValueAtTime(0.0001, t0)
        gain.gain.linearRampToValueAtTime(params.gainPeak, t0 + 0.004)
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + params.durationSec)

        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(t0)
        osc.stop(t0 + params.durationSec + 0.01)
    } catch {
        // Ignore audio failures gracefully
    }
}

/** Crisp tactile click for PIN keypad digits (0–9). */
export function playPosKeyTap(): void {
    playEnvelopeTone({
        startHz: 1040,
        endHz: 760,
        durationSec: 0.032,
        gainPeak: 0.24,
        type: 'triangle',
    })
}

/** Softer lower click for Clear / Backspace keypad controls. */
export function playPosKeyClear(): void {
    playEnvelopeTone({
        startHz: 560,
        endHz: 390,
        durationSec: 0.038,
        gainPeak: 0.2,
        type: 'triangle',
    })
}

/** Light subtle register tap when adding a menu item. */
export function playPosItemTap(): void {
    playEnvelopeTone({
        startHz: 880,
        endHz: 680,
        durationSec: 0.024,
        gainPeak: 0.14,
        type: 'sine',
    })
}

/** Clean two-note positive chime on PIN verified or payment completed. */
export function playPosSuccessChime(): void {
    playEnvelopeTone({
        startHz: 660,
        endHz: 660,
        durationSec: 0.075,
        gainPeak: 0.2,
        type: 'sine',
        delaySec: 0,
    })
    playEnvelopeTone({
        startHz: 990,
        endHz: 1020,
        durationSec: 0.11,
        gainPeak: 0.22,
        type: 'sine',
        delaySec: 0.065,
    })
}

/** Soft low double-buzz on invalid PIN or blocked action. */
export function playPosErrorTone(): void {
    playEnvelopeTone({
        startHz: 250,
        endHz: 200,
        durationSec: 0.08,
        gainPeak: 0.22,
        type: 'sawtooth',
        delaySec: 0,
    })
    playEnvelopeTone({
        startHz: 210,
        endHz: 165,
        durationSec: 0.11,
        gainPeak: 0.2,
        type: 'sawtooth',
        delaySec: 0.095,
    })
}
