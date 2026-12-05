package com.tacosgavilan.pos

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.animation.LinearInterpolator
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Official Tacos Gavilan Native Android `SurpriseLoaderView` (60fps GPU-composited, `v1.3.3`).
 * 100% faithful match to the original transparent `components/SurpriseLoader.tsx` & `app/globals.css`:
 * - ZERO white circle ring behind the logo (`Color.TRANSPARENT` `256dp × 256dp` stage)
 * - Logo (`256dp × 256dp`) <-> `"Ya está."` (`256dp × 71dp`) symmetric `1400ms` `ease-in-out` swap
 *   (`scale(1.1) rotate(0deg)` <-> `scale(0.75) rotate(12deg)`) with exact `-700ms` phase offset
 * - Soft radial-gradient `28dp × 28dp` red & yellow orbs rotating smoothly over `3000ms` linear infinite
 * - Transparent overlay backdrop (`#0D0F172A` = `bg-slate-900/5`) over loaded WebView, or clean `#F8FAFC`
 *   canvas during cold boot / `LOADER_PREVIEW`
 * - Respects Android reduced-motion (`ANIMATOR_DURATION_SCALE == 0f`) and cleans up all animators cleanly
 */
class SurpriseLoaderView(context: Context) : FrameLayout(context) {

    companion object {
        private const val FADE_OUT_MS = 240L
        private const val SAFETY_AUTO_HIDE_MS = 12_000L
    }

    private val density = resources.displayMetrics.density
    private val mainHandler = Handler(Looper.getMainLooper())
    private val fadeInterpolator = PathInterpolator(0.42f, 0f, 0.58f, 1f)

    private val orbitContainer: FrameLayout
    private val logoImageView: ImageView
    private val yaEstaImageView: ImageView
    private val messageTextView: TextView
    private val subMessageTextView: TextView

    private var orbitAnimator: ObjectAnimator? = null
    private var coreAnimator: ValueAnimator? = null
    private var isHiding: Boolean = false
    private var currentPhaseMode: SurpriseLoaderMath.PhaseMode = SurpriseLoaderMath.PhaseMode.AUTO

    private val safetyHideRunnable = Runnable {
        if (visibility == View.VISIBLE && currentPhaseMode == SurpriseLoaderMath.PhaseMode.AUTO) {
            hide(fadeOut = true)
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()

    private fun radialOrbDrawable(centerHex: String, midHex: String, edgeHex: String, radiusPx: Float): GradientDrawable {
        val colors = intArrayOf(
            Color.parseColor(centerHex),
            Color.parseColor(midHex),
            Color.parseColor(edgeHex)
        )
        return GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            gradientType = GradientDrawable.RADIAL_GRADIENT
            gradientRadius = radiusPx
            setGradientCenter(0.5f, 0.5f)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                setColors(colors, floatArrayOf(0f, 0.45f, 0.75f))
            } else {
                setColors(colors)
            }
        }
    }

    init {
        layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        setBackgroundColor(Color.parseColor("#F8FAFC"))
        clipChildren = false
        clipToPadding = false
        isClickable = true
        isFocusable = true
        visibility = View.GONE

        val column = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            clipChildren = false
            clipToPadding = false
            layoutParams = LayoutParams(
                LayoutParams.WRAP_CONTENT,
                LayoutParams.WRAP_CONTENT,
                Gravity.CENTER
            )
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }

        // 100% Transparent Stage (256dp x 256dp = Tailwind w-64 h-64, ZERO white circle behind logo)
        val stageSize = dp(256)
        val stageFrame = FrameLayout(context).apply {
            setBackgroundColor(Color.TRANSPARENT)
            layoutParams = LinearLayout.LayoutParams(stageSize, stageSize)
            clipChildren = false
            clipToPadding = false
        }

        // Stage 1: Official Tacos Gavilan Logo (256dp x 256dp, 100% GPU hardware layer)
        logoImageView = ImageView(context).apply {
            setImageResource(R.drawable.tacos_gavilan_logo)
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Tacos Gavilan"
            layoutParams = LayoutParams(stageSize, stageSize, Gravity.CENTER)
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
        }

        // Stage 2: Official "Ya está." wordmark (256dp x 71dp, exact 1196:333 aspect ratio, GPU layer)
        yaEstaImageView = ImageView(context).apply {
            setImageResource(R.drawable.tacos_gavilan_ya_esta)
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Ya esta"
            layoutParams = LayoutParams(stageSize, dp(71), Gravity.CENTER)
            alpha = 0f
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
        }

        // Soft Radial-Gradient Orbital Particles (3000ms linear infinite, 28dp x 28dp = w-7 h-7, GPU layer)
        orbitContainer = FrameLayout(context).apply {
            setBackgroundColor(Color.TRANSPARENT)
            layoutParams = LayoutParams(stageSize, stageSize, Gravity.CENTER)
            clipChildren = false
            clipToPadding = false
            translationZ = dp(4).toFloat()
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
        }

        val orbSize = dp(28)
        val orbRadius = orbSize / 2f
        val redOrb = View(context).apply {
            background = radialOrbDrawable("#8CEF4444", "#40EF4444", "#00EF4444", orbRadius)
            layoutParams = LayoutParams(orbSize, orbSize, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
                topMargin = -dp(4)
            }
        }
        val yellowOrb = View(context).apply {
            background = radialOrbDrawable("#8CEAB308", "#40EAB308", "#00EAB308", orbRadius)
            layoutParams = LayoutParams(orbSize, orbSize, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
                bottomMargin = -dp(4)
            }
        }
        orbitContainer.addView(redOrb)
        orbitContainer.addView(yellowOrb)

        stageFrame.addView(logoImageView)
        stageFrame.addView(yaEstaImageView)
        stageFrame.addView(orbitContainer)

        // Message & Brand Subtitle matching components/SurpriseLoader.tsx (mt-8, text-sm slate-500 / text-xs slate-400)
        messageTextView = TextView(context).apply {
            text = "Cargando Gavilan POS..."
            textSize = 14f
            setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL))
            setTextColor(Color.parseColor("#64748B"))
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(32) }
        }

        subMessageTextView = TextView(context).apply {
            text = "Tacos Gavilan"
            textSize = 12f
            setTypeface(null, Typeface.NORMAL)
            setTextColor(Color.parseColor("#94A3B8"))
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(4) }
        }

        column.addView(stageFrame)
        column.addView(messageTextView)
        column.addView(subMessageTextView)
        addView(column)
    }

    private fun isReducedMotionEnabled(): Boolean {
        return try {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f
            ) == 0f
        } catch (_: Throwable) {
            false
        }
    }

    private fun applyCoreFrame(progress: Float) {
        val logoState = SurpriseLoaderMath.evaluateLogo(progress)
        logoImageView.alpha = logoState.alpha
        logoImageView.scaleX = logoState.scale
        logoImageView.scaleY = logoState.scale
        logoImageView.translationY = logoState.translateYDp * density
        logoImageView.rotation = logoState.rotationDeg

        val yaState = SurpriseLoaderMath.evaluateYaEsta(progress)
        yaEstaImageView.alpha = yaState.alpha
        yaEstaImageView.scaleX = yaState.scale
        yaEstaImageView.scaleY = yaState.scale
        yaEstaImageView.translationY = yaState.translateYDp * density
        yaEstaImageView.rotation = yaState.rotationDeg
    }

    private fun stopAnimators() {
        orbitAnimator?.cancel()
        orbitAnimator = null
        coreAnimator?.cancel()
        coreAnimator = null
    }

    private fun startAnimators() {
        stopAnimators()

        if (currentPhaseMode == SurpriseLoaderMath.PhaseMode.LOGO) {
            orbitContainer.alpha = 1f
            orbitContainer.rotation = 35f
            applyCoreFrame(SurpriseLoaderMath.evaluateFrozenProgress(SurpriseLoaderMath.PhaseMode.LOGO))
            return
        }

        if (currentPhaseMode == SurpriseLoaderMath.PhaseMode.YA_ESTA) {
            orbitContainer.alpha = 1f
            orbitContainer.rotation = 145f
            applyCoreFrame(SurpriseLoaderMath.evaluateFrozenProgress(SurpriseLoaderMath.PhaseMode.YA_ESTA))
            return
        }

        if (isReducedMotionEnabled()) {
            orbitContainer.alpha = 0.45f
            orbitContainer.rotation = 0f
            logoImageView.alpha = 1f
            logoImageView.scaleX = 1.05f
            logoImageView.scaleY = 1.05f
            logoImageView.translationY = 0f
            logoImageView.rotation = 0f
            yaEstaImageView.alpha = 0f
            yaEstaImageView.scaleX = 1f
            yaEstaImageView.scaleY = 1f
            yaEstaImageView.translationY = 0f
            yaEstaImageView.rotation = 0f
            return
        }

        orbitContainer.alpha = 1f
        orbitAnimator = ObjectAnimator.ofFloat(orbitContainer, View.ROTATION, 0f, 360f).apply {
            duration = SurpriseLoaderMath.ORBIT_CYCLE_MS
            interpolator = LinearInterpolator()
            repeatCount = ValueAnimator.INFINITE
            repeatMode = ValueAnimator.RESTART
            start()
        }

        applyCoreFrame(0f)
        coreAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = SurpriseLoaderMath.CORE_CYCLE_MS
            interpolator = LinearInterpolator()
            repeatCount = ValueAnimator.INFINITE
            repeatMode = ValueAnimator.RESTART
            addUpdateListener { anim ->
                applyCoreFrame(anim.animatedValue as Float)
            }
            start()
        }
    }

    fun show(
        message: String,
        subMessage: String = "Tacos Gavilan",
        phaseMode: SurpriseLoaderMath.PhaseMode = SurpriseLoaderMath.PhaseMode.AUTO,
        enableSafetyTimeout: Boolean = true,
        overlayMode: Boolean = false
    ) {
        mainHandler.removeCallbacks(safetyHideRunnable)
        animate().cancel()
        isHiding = false
        currentPhaseMode = phaseMode

        // Transparent/translucent veil over loaded WebView (`bg-slate-900/5`), clean #F8FAFC only on cold boot / preview
        setBackgroundColor(
            if (overlayMode) Color.parseColor("#0D0F172A") else Color.parseColor("#F8FAFC")
        )

        messageTextView.text = message.ifBlank { "Cargando Gavilan POS..." }
        subMessageTextView.text = subMessage.ifBlank { "Tacos Gavilan" }

        alpha = 1f
        visibility = View.VISIBLE
        startAnimators()

        if (enableSafetyTimeout && phaseMode == SurpriseLoaderMath.PhaseMode.AUTO) {
            mainHandler.postDelayed(safetyHideRunnable, SAFETY_AUTO_HIDE_MS)
        }
    }

    fun hide(fadeOut: Boolean = true) {
        mainHandler.removeCallbacks(safetyHideRunnable)
        if (visibility != View.VISIBLE || isHiding) return

        if (!fadeOut) {
            animate().cancel()
            stopAnimators()
            alpha = 1f
            visibility = View.GONE
            return
        }

        isHiding = true
        animate().cancel()
        animate()
            .alpha(0f)
            .setDuration(FADE_OUT_MS)
            .setInterpolator(fadeInterpolator)
            .setListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    isHiding = false
                    stopAnimators()
                    visibility = View.GONE
                    alpha = 1f
                }

                override fun onAnimationCancel(animation: Animator) {
                    isHiding = false
                }
            })
            .start()
    }

    override fun onDetachedFromWindow() {
        mainHandler.removeCallbacks(safetyHideRunnable)
        animate().cancel()
        stopAnimators()
        super.onDetachedFromWindow()
    }
}
