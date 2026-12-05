package com.tacosgavilan.pos

import kotlin.math.abs

/**
 * Pure JVM keyframe interpolation math for the official Tacos Gavilan `SurpriseLoader`
 * matching `components/SurpriseLoader.tsx` & `app/globals.css` (`v1.3.3` transparent original):
 * - Single symmetric `teg-loader-swap` (`1400ms`, CSS `ease-in-out` = `cubic-bezier(0.42, 0, 0.58, 1)`)
 *   * `0.00..0.18`: `alpha = 1.0`, `scale = 1.10`, `rotationDeg = 0°`
 *   * `0.18..0.50`: eases smoothly to `alpha = 0.0`, `scale = 0.75`, `rotationDeg = 12°`
 *   * `0.50..0.68`: holds `alpha = 0.0`, `scale = 0.75`, `rotationDeg = 12°`
 *   * `0.68..1.00`: eases smoothly back to `alpha = 1.0`, `scale = 1.10`, `rotationDeg = 0°`
 * - Logo evaluates `teg-loader-swap(t)`; `"Ya está."` evaluates `teg-loader-swap((t + 0.5) % 1.0)` (`-0.7s` offset).
 * - Soft radial-gradient red & yellow orbs rotate `0° -> 360°` over `3000ms` linear infinite.
 */
object SurpriseLoaderMath {

    const val CORE_CYCLE_MS = 1400L
    const val YA_ESTA_PHASE_OFFSET = 0.5f // exact -700ms offset in 1400ms cycle
    const val ORBIT_CYCLE_MS = 3000L

    enum class PhaseMode {
        AUTO,
        LOGO,
        YA_ESTA;

        companion object {
            fun parse(raw: String?): PhaseMode {
                return when (raw?.trim()?.uppercase()) {
                    "LOGO" -> LOGO
                    "YA_ESTA", "YAESTA", "YA_ESTÁ" -> YA_ESTA
                    else -> AUTO
                }
            }
        }
    }

    data class Keyframe(
        val t: Float,
        val alpha: Float,
        val scale: Float,
        val translateYDp: Float,
        val rotationDeg: Float
    )

    data class TransformState(
        val alpha: Float,
        val scale: Float,
        val translateYDp: Float,
        val rotationDeg: Float
    )

    val SWAP_KEYFRAMES = listOf(
        Keyframe(0.00f, 1.00f, 1.10f, 0f, 0f),
        Keyframe(0.18f, 1.00f, 1.10f, 0f, 0f),
        Keyframe(0.50f, 0.00f, 0.75f, 0f, 12f),
        Keyframe(0.68f, 0.00f, 0.75f, 0f, 12f),
        Keyframe(1.00f, 1.00f, 1.10f, 0f, 0f)
    )

    /**
     * Evaluates CSS `ease-in-out` (`cubic-bezier(0.42, 0.0, 0.58, 1.0)`) deterministically on JVM.
     */
    fun easeInOut(x: Float): Float {
        val clamped = x.coerceIn(0f, 1f)
        if (clamped == 0f || clamped == 1f) return clamped
        val x1 = 0.42f
        val y1 = 0.0f
        val x2 = 0.58f
        val y2 = 1.0f

        var lo = 0f
        var hi = 1f
        var u = clamped
        for (i in 0 until 8) {
            val inv = 1f - u
            val bx = 3f * inv * inv * u * x1 + 3f * inv * u * u * x2 + u * u * u
            val err = bx - clamped
            if (abs(err) < 1e-5f) break
            if (err < 0f) lo = u else hi = u
            val dbx = 3f * inv * inv * x1 + 6f * inv * u * (x2 - x1) + 3f * u * u * (1f - x2)
            val next = if (abs(dbx) > 1e-5f) u - err / dbx else (lo + hi) * 0.5f
            u = if (next in lo..hi) next else (lo + hi) * 0.5f
        }
        val inv = 1f - u
        return (3f * inv * inv * u * y1 + 3f * inv * u * u * y2 + u * u * u).coerceIn(0f, 1f)
    }

    private fun lerp(a: Float, b: Float, f: Float): Float = a + (b - a) * f

    fun evaluateSwap(progress: Float): TransformState {
        val wrapped = ((progress % 1f) + 1f) % 1f
        if (wrapped <= SWAP_KEYFRAMES.first().t) {
            val k = SWAP_KEYFRAMES.first()
            return TransformState(k.alpha, k.scale, k.translateYDp, k.rotationDeg)
        }
        for (i in 0 until SWAP_KEYFRAMES.lastIndex) {
            val k0 = SWAP_KEYFRAMES[i]
            val k1 = SWAP_KEYFRAMES[i + 1]
            if (wrapped <= k1.t) {
                val span = (k1.t - k0.t).coerceAtLeast(1e-6f)
                val local = ((wrapped - k0.t) / span).coerceIn(0f, 1f)
                val eased = easeInOut(local)
                return TransformState(
                    alpha = lerp(k0.alpha, k1.alpha, eased),
                    scale = lerp(k0.scale, k1.scale, eased),
                    translateYDp = lerp(k0.translateYDp, k1.translateYDp, eased),
                    rotationDeg = lerp(k0.rotationDeg, k1.rotationDeg, eased)
                )
            }
        }
        val last = SWAP_KEYFRAMES.last()
        return TransformState(last.alpha, last.scale, last.translateYDp, last.rotationDeg)
    }

    fun evaluateLogo(progress: Float): TransformState = evaluateSwap(progress)

    fun evaluateYaEsta(progress: Float): TransformState = evaluateSwap(progress + YA_ESTA_PHASE_OFFSET)

    fun evaluateFrozenProgress(phase: PhaseMode): Float = when (phase) {
        PhaseMode.YA_ESTA -> 0.59f // center of Ya Esta hold (0.59 + 0.5 = 0.09)
        else -> 0.09f              // center of Logo hold (0.00..0.18)
    }
}
