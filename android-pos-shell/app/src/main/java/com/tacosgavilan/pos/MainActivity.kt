package com.tacosgavilan.pos

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.database.ContentObserver
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SoundEffectConstants
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * Unified Android 14 Kiosk & Gavilan Guardian Activity (`v1.3.0`) supporting 6 native device roles:
 * 1) Caja POS Pro (`/gavilan-pos/terminal`)
 * 2) KDS Cocina (`/gavilan-pos/kds?mode=KITCHEN&station=...`)
 * 3) Drive-Thru Ventanilla KDS 1 (`/gavilan-pos/kds?mode=DT_WINDOW&station=DT_WINDOW`)
 * 4) Drive-Thru Cocina KDS 2 (`/gavilan-pos/kds?mode=DT_PREP&station=DT_PREP`)
 * 5) Pantalla Cliente CFD (`/gavilan-pos/cfd`)
 * 6) Kiosco Auto-Pedido (`/gavilan-pos/kiosk`)
 *
 * Also provides USB/Bluetooth Hardware Bump Bar key dispatch (`gavilan-bump-key`),
 * 5-tap Manager PIN Gate with 5-attempt 30s lockout, Device Owner Lock Task & Status Bar suppression
 * (keeping Wireless ADB enabled by default), WebView renderer crash recovery, and rich telemetry.
 */
class MainActivity : AppCompatActivity() {

    private enum class RoleChoice {
        POS,
        KDS_KITCHEN,
        DT_WINDOW,
        DT_PREP,
        CFD,
        KIOSK
    }

    private data class RoleCardRefs(
        val box: LinearLayout,
        val roleBadge: TextView,
        val statusBadge: TextView
    )

    companion object {
        private const val REQ_CAMERA_PERMISSION = 4014
    }

    private lateinit var prefs: TerminalPrefs
    private lateinit var guardian: GuardianManager
    private lateinit var offlineWebCache: OfflineWebCache
    private lateinit var bridge: HardwareBridge
    private val pinGuard = PinAttemptGuard()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var lastRenderCrashMs = 0L

    @Volatile
    private var currentWebViewUrl: String = ""
    @Volatile
    private var forceOfflineForTest: Boolean = false
    private var mainFrameHadError: Boolean = false
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingWebPermissionResources: Array<String>? = null

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var surpriseLoaderView: SurpriseLoaderView
    private lateinit var offlineOverlay: LinearLayout
    private lateinit var offlineTitle: TextView
    private lateinit var offlineMessage: TextView
    private lateinit var modeSelectorOverlay: ScrollView
    private lateinit var modeSelectorOuter: LinearLayout
    private lateinit var modeSelectorCard: LinearLayout
    private lateinit var pinGateOverlay: FrameLayout

    private var loaderPreviewActive: Boolean = false
    private var hasCompletedInitialPageLoad: Boolean = false
    private var hideNavbarObserver: ContentObserver? = null
    private var statusBarDispObserver: ContentObserver? = null
    private var hardwareEventsReceiver: BroadcastReceiver? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var pinToneGenerator: ToneGenerator? = null
    private var lastInsetsRehideMs: Long = 0L
    private var consecutiveInsetsRehideCount: Int = 0
    private var lastInsetsWindowStartMs: Long = 0L

    private val hideLoaderSettledRunnable = Runnable {
        if (!loaderPreviewActive && ::surpriseLoaderView.isInitialized) {
            surpriseLoaderView.hide(fadeOut = true)
        }
    }
    private val reapplyImmersiveRunnable = Runnable {
        if (!isFinishing && !isDestroyed && ::prefs.isInitialized && !prefs.isKioskTemporarilyPaused()) {
            applyImmersiveFullscreen()
        }
    }
    private val offlineAutoRetryRunnable = Runnable {
        if (
            !isFinishing &&
            !isDestroyed &&
            ::offlineOverlay.isInitialized &&
            offlineOverlay.visibility == View.VISIBLE &&
            modeSelectorOverlay.visibility != View.VISIBLE &&
            pinGateOverlay.visibility != View.VISIBLE &&
            prefs.isModeConfigured()
        ) {
            loadConfiguredUrl(isBackgroundRetry = true)
        }
    }

    // Native Mode Selector UI references (3x2 grid = 6 native roles)
    private lateinit var guardianStatusPill: TextView
    private lateinit var deviceStatusBadge: TextView
    private lateinit var posCardRefs: RoleCardRefs
    private lateinit var kdsKitchenCardRefs: RoleCardRefs
    private lateinit var dtWindowCardRefs: RoleCardRefs
    private lateinit var dtPrepCardRefs: RoleCardRefs
    private lateinit var cfdCardRefs: RoleCardRefs
    private lateinit var kioskCardRefs: RoleCardRefs

    private lateinit var kdsStationSection: LinearLayout
    private lateinit var posStationSection: LinearLayout
    private lateinit var posStationLabel: TextView
    private lateinit var posStationInput: EditText
    private lateinit var kioskStationSection: LinearLayout
    private lateinit var kioskStationInput: EditText
    private lateinit var dtInfoSection: LinearLayout
    private lateinit var dtInfoTitle: TextView
    private lateinit var dtInfoSubtitle: TextView
    private lateinit var storeSpinner: Spinner
    private lateinit var presetLocalBtn: Button
    private lateinit var presetCloudBtn: Button
    private lateinit var allowAdbCheckBox: CheckBox
    private lateinit var guardianTelemetryLine: TextView
    private lateinit var defaultPinWarningBadge: TextView
    private lateinit var customOverrideInput: EditText
    private lateinit var clearOverrideLink: TextView
    private lateinit var urlPreviewText: TextView
    private lateinit var cancelSetupBtn: Button
    private lateinit var startTerminalBtn: Button

    // Native Manager PIN Gate UI references
    private lateinit var pinDotsView: TextView
    private lateinit var pinErrorView: TextView
    private var pinBuffer: String = ""

    private val kdsStationButtons = LinkedHashMap<String, Button>()
    private val posPresetButtons = LinkedHashMap<String, Button>()
    private val kioskPresetButtons = LinkedHashMap<String, Button>()

    // Draft configuration while the Mode Selector screen is open
    private var draftRoleChoice: RoleChoice = RoleChoice.POS
    private var draftKdsKitchenStation: String = TerminalPrefs.DEFAULT_KDS_STATION
    private var draftPosStation: String = TerminalPrefs.DEFAULT_STATION_ID
    private var draftKioskStation: String = TerminalPrefs.DEFAULT_KIOSK_STATION_ID
    private var draftStoreNumber: Int = TerminalPrefs.DEFAULT_STORE_NUMBER
    private var draftServerBase: String = BuildConfig.DEFAULT_LOCAL_BASE
    private var isPopulatingSelector: Boolean = false

    private var cornerTapCount = 0
    private var lastCornerTapMs = 0L

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()

    private fun roundedBox(
        fillColor: String,
        strokeColor: String? = null,
        strokeDp: Int = 1,
        radiusDp: Int = 12
    ): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp).toFloat()
            setColor(Color.parseColor(fillColor))
            if (strokeColor != null && strokeDp > 0) {
                setStroke(dp(strokeDp), Color.parseColor(strokeColor))
            }
        }
    }

    private fun computeSelectorCardWidth(): Int {
        return minOf(resources.displayMetrics.widthPixels - dp(48), dp(1180)).coerceAtLeast(dp(320))
    }

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        prefs = TerminalPrefs(this)
        guardian = GuardianManager(this, prefs)
        guardian.installCrashWatchdog()
        guardian.acquireKeepAliveWakeLock()
        offlineWebCache = OfflineWebCache(
            context = applicationContext,
            configuredServerBaseProvider = { prefs.getServerBase() },
            customOverrideUrlProvider = { prefs.getCustomOverrideUrl() }
        )
        bridge = HardwareBridge(this, prefs, guardian, pinGuard)

        if (prefs.isKioskTemporarilyPaused()) {
            showSystemBars()
        } else {
            applyImmersiveFullscreen()
        }

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#F8FAFC"))
        }
        val root = rootContainer

        webView = createConfiguredWebView()
        if (prefs.getLastSeenVersionCode() != BuildConfig.VERSION_CODE) {
            try {
                webView.clearCache(true)
            } catch (_: Throwable) {
            }
            prefs.setLastSeenVersionCode(BuildConfig.VERSION_CODE)
        }
        surpriseLoaderView = SurpriseLoaderView(this)
        offlineOverlay = buildOfflineOverlay()
        modeSelectorOverlay = buildModeSelectorOverlay()
        pinGateOverlay = buildManagerPinGateOverlay()

        // Invisible technician hotspot in top-left corner (5 rapid taps -> Manager PIN Gate -> Guardian/Mode Selector)
        val secretHotspot = View(this).apply {
            layoutParams = FrameLayout.LayoutParams(dp(56), dp(56), Gravity.TOP or Gravity.START)
            setOnTouchListener { _, ev ->
                if (
                    ev.action == MotionEvent.ACTION_DOWN &&
                    modeSelectorOverlay.visibility != View.VISIBLE &&
                    pinGateOverlay.visibility != View.VISIBLE
                ) {
                    val now = System.currentTimeMillis()
                    if (now - lastCornerTapMs > 2500L) cornerTapCount = 0
                    lastCornerTapMs = now
                    cornerTapCount++
                    if (cornerTapCount >= 5) {
                        cornerTapCount = 0
                        showManagerPinGate()
                    }
                }
                false // pass tap through to WebView normally
            }
        }

        root.addView(webView)
        root.addView(surpriseLoaderView)
        root.addView(offlineOverlay)
        root.addView(modeSelectorOverlay)
        root.addView(pinGateOverlay)
        root.addView(secretHotspot)
        setContentView(root)

        // Block accidental Back button exit in Kiosk mode; allow closing overlays safely
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (pinGateOverlay.visibility == View.VISIBLE) {
                    hideManagerPinGate()
                    return
                }
                if (modeSelectorOverlay.visibility == View.VISIBLE && prefs.isModeConfigured()) {
                    hideAllNativeOverlays()
                }
            }
        })

        // Apply Gavilan Guardian policy (Device Owner Lock Task + Status Bar / OEM Nav Bar suppression, ADB kept enabled by default)
        guardian.applyGuardianPolicy(this, forceStartLockTask = false)
        registerImmersiveGuards()
        registerHardwareBroadcastReceiver()
        registerNetworkReconnectCallback()

        // Process ADB / launcher intent extras first (supports automated screen switching across all 6 roles)
        if (!handleLaunchIntent(intent)) {
            if (!prefs.isModeConfigured()) {
                showServerSelectorDialog()
            } else {
                loadConfiguredUrl()
            }
        }
    }

    /**
     * USB / Bluetooth Hardware Bump Bar Key Dispatch for KDS mode.
     * Forwards `1-9`, `ENTER`, `R`, `A`, `P` (including numpad codes from industrial KRS bump bars)
     * directly into the WebView via `window.dispatchEvent(new CustomEvent('gavilan-bump-key', ...))`.
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (
            ::modeSelectorOverlay.isInitialized &&
            ::pinGateOverlay.isInitialized &&
            modeSelectorOverlay.visibility != View.VISIBLE &&
            pinGateOverlay.visibility != View.VISIBLE &&
            ::prefs.isInitialized &&
            prefs.getDeviceMode() == TerminalPrefs.MODE_KDS
        ) {
            val mapped = BumpBarMapper.mapKeyCode(event.keyCode)
            if (mapped != null) {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 && ::webView.isInitialized) {
                    webView.evaluateJavascript(BumpBarMapper.buildDispatchJs(mapped), null)
                }
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        return WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#F8FAFC"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                cacheMode = WebSettings.LOAD_DEFAULT
                useWideViewPort = true
                loadWithOverviewMode = true
                builtInZoomControls = false
                displayZoomControls = false
                setSupportZoom(false)
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            }
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            addJavascriptInterface(bridge, "GavilanHardware")
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest?) {
                    if (request == null) return
                    val originUrl = request.origin?.toString()
                    if (!OriginSecurityPolicy.isAllowedWebOrigin(
                            url = originUrl,
                            configuredServerBase = prefs.getServerBase(),
                            customOverrideUrl = prefs.getCustomOverrideUrl()
                        )
                    ) {
                        request.deny()
                        return
                    }
                    val allowedResources = request.resources.filter { res ->
                        res == PermissionRequest.RESOURCE_VIDEO_CAPTURE ||
                            res == PermissionRequest.RESOURCE_AUDIO_CAPTURE
                    }.toTypedArray()
                    if (allowedResources.isEmpty()) {
                        request.deny()
                        return
                    }
                    val needsCamera = allowedResources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    val cameraGranted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.CAMERA
                    ) == PackageManager.PERMISSION_GRANTED

                    if (needsCamera && !cameraGranted) {
                        if (guardian.tryAutoGrantCameraPermission()) {
                            request.grant(allowedResources)
                        } else {
                            pendingWebPermissionRequest?.deny()
                            pendingWebPermissionRequest = request
                            pendingWebPermissionResources = allowedResources
                            ActivityCompat.requestPermissions(
                                this@MainActivity,
                                arrayOf(Manifest.permission.CAMERA),
                                REQ_CAMERA_PERMISSION
                            )
                        }
                    } else {
                        request.grant(allowedResources)
                    }
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val targetUrl = request?.url?.toString().orEmpty()
                    val allowed = OriginSecurityPolicy.isAllowedWebOrigin(
                        url = targetUrl,
                        configuredServerBase = prefs.getServerBase(),
                        customOverrideUrl = prefs.getCustomOverrideUrl()
                    )
                    if (!allowed) {
                        if (request?.isForMainFrame == true) {
                            runOnUiThread {
                                Toast.makeText(
                                    this@MainActivity,
                                    "Navegacion bloqueada por Gavilan Guardian (origen no autorizado).",
                                    Toast.LENGTH_SHORT
                                ).show()
                            }
                        }
                        return true
                    }
                    return false
                }

                override fun shouldInterceptRequest(
                    view: WebView?,
                    request: WebResourceRequest?
                ): WebResourceResponse? {
                    return offlineWebCache.intercept(request, forceOffline = forceOfflineForTest)
                }

                override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                    super.onPageStarted(view, url, favicon)
                    val isErrorDoc = url?.startsWith("chrome-error://") == true
                    val isBlankDoc = url.equals("about:blank", ignoreCase = true)
                    if (!url.isNullOrBlank() && !isErrorDoc && !isBlankDoc) {
                        mainFrameHadError = false
                        currentWebViewUrl = url
                    }
                    if (
                        !isErrorDoc &&
                        !loaderPreviewActive &&
                        offlineOverlay.visibility != View.VISIBLE &&
                        modeSelectorOverlay.visibility != View.VISIBLE &&
                        pinGateOverlay.visibility != View.VISIBLE &&
                        surpriseLoaderView.visibility != View.VISIBLE
                    ) {
                        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
                        surpriseLoaderView.show(
                            message = resolveLoaderMessageForCurrentMode(),
                            subMessage = "Tacos Gavilan",
                            phaseMode = SurpriseLoaderMath.PhaseMode.AUTO,
                            enableSafetyTimeout = true,
                            overlayMode = hasCompletedInitialPageLoad
                        )
                    }
                }

                override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                    super.doUpdateVisitedHistory(view, url, isReload)
                    if (!url.isNullOrBlank() && !url.startsWith("chrome-error://")) {
                        currentWebViewUrl = url
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    val isErrorDoc = mainFrameHadError || url?.startsWith("chrome-error://") == true
                    if (isErrorDoc) {
                        if (!loaderPreviewActive) {
                            mainHandler.removeCallbacks(hideLoaderSettledRunnable)
                            surpriseLoaderView.hide(fadeOut = false)
                        }
                        if (
                            modeSelectorOverlay.visibility != View.VISIBLE &&
                            pinGateOverlay.visibility != View.VISIBLE
                        ) {
                            offlineOverlay.visibility = View.VISIBLE
                        }
                        return
                    }
                    if (!url.isNullOrBlank()) {
                        currentWebViewUrl = url
                    }
                    hasCompletedInitialPageLoad = true
                    CookieManager.getInstance().flush()
                    mainHandler.removeCallbacks(offlineAutoRetryRunnable)
                    offlineOverlay.visibility = View.GONE
                    if (!loaderPreviewActive) {
                        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
                        mainHandler.postDelayed(hideLoaderSettledRunnable, 180L)
                    }
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    if (request?.isForMainFrame == true) {
                        mainFrameHadError = true
                        if (
                            modeSelectorOverlay.visibility != View.VISIBLE &&
                            pinGateOverlay.visibility != View.VISIBLE
                        ) {
                            mainHandler.removeCallbacks(hideLoaderSettledRunnable)
                            if (!loaderPreviewActive) {
                                surpriseLoaderView.hide(fadeOut = false)
                            }
                            offlineMessage.text =
                                "No se pudo conectar a:\n${prefs.getResolvedTargetUrl()}\n\nDetalle: ${error?.description ?: "Sin red"}\n\nReintentando automaticamente cada 6s..."
                            offlineOverlay.visibility = View.VISIBLE
                            mainHandler.removeCallbacks(offlineAutoRetryRunnable)
                            mainHandler.postDelayed(offlineAutoRetryRunnable, 6_000L)
                        }
                    }
                }

                override fun onReceivedSslError(
                    view: WebView?,
                    handler: SslErrorHandler?,
                    error: SslError?
                ) {
                    handler?.cancel()
                }

                override fun onRenderProcessGone(
                    view: WebView?,
                    detail: RenderProcessGoneDetail?
                ): Boolean {
                    recoverWebViewAfterRenderCrash(view)
                    return true
                }
            }
        }
    }

    /**
     * Safely destroys a WebView whose Android renderer process crashed or was evicted under memory
     * pressure, replaces it with a fresh WebView at layer 0, and reloads the active terminal URL.
     */
    private fun recoverWebViewAfterRenderCrash(deadView: WebView?) {
        val now = System.currentTimeMillis()
        val rapidCrash = (now - lastRenderCrashMs) < 10_000L
        lastRenderCrashMs = now

        try {
            val targetToRemove = deadView ?: webView
            rootContainer.removeView(targetToRemove)
            targetToRemove.stopLoading()
            targetToRemove.removeJavascriptInterface("GavilanHardware")
            targetToRemove.destroy()
        } catch (_: Throwable) {
        }

        val freshWebView = createConfiguredWebView()
        webView = freshWebView
        rootContainer.addView(freshWebView, 0)

        val delayMs = if (rapidCrash) 1500L else 150L
        mainHandler.postDelayed({
            if (!isFinishing && !isDestroyed && prefs.isModeConfigured()) {
                loadConfiguredUrl()
            }
        }, delayMs)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == UsbManager.ACTION_USB_DEVICE_ATTACHED) {
            val device: UsbDevice? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(UsbManager.EXTRA_DEVICE)
            }
            dispatchWebEvent("gavilan-usb-event", "{action:'ATTACHED',vendorId:${device?.vendorId ?: 0},productId:${device?.productId ?: 0}}")
            return
        }
        handleLaunchIntent(intent)
    }

    /**
     * Handles explicit launch intent extras for automated deployment and rapid role switching:
     * - `--es open_mode POS|KDS|KITCHEN|DT_WINDOW|DT_PREP|CFD|KIOSK|SELECTOR`
     * - `--es kds_station DT_WINDOW|DT_PREP|ALL_EXPO|PARRILLA|LINEA|TORTILLAS|BEBIDAS`
     * - `--es station caja_1|kiosk_1`
     * - `--ei store_number 14` (or `--ei store 14` / `--es store 14`)
     * - `--es server_base http://192.168.0.204:3000`
     */
    private fun handleLaunchIntent(intent: Intent?): Boolean {
        if (intent == null) return false

        val rawOpenMode = intent.getStringExtra("open_mode")?.trim()?.uppercase().orEmpty()
        val rawKdsStation = intent.getStringExtra("kds_station")?.trim().orEmpty()
        val rawStation = intent.getStringExtra("station")?.trim().orEmpty()
        val rawServerBase = intent.getStringExtra("server_base")?.trim().orEmpty()
        val hasForceOfflineExtra = intent.hasExtra("test_force_offline")

        val extraStoreInt = when {
            intent.hasExtra("store_number") -> {
                val asInt = intent.getIntExtra("store_number", -1)
                if (asInt > 0) asInt else intent.getStringExtra("store_number")?.toIntOrNull() ?: -1
            }
            intent.hasExtra("store") -> {
                val asInt = intent.getIntExtra("store", -1)
                if (asInt > 0) asInt else intent.getStringExtra("store")?.toIntOrNull() ?: -1
            }
            else -> -1
        }

        if (
            rawOpenMode.isEmpty() &&
            rawKdsStation.isEmpty() &&
            rawStation.isEmpty() &&
            rawServerBase.isEmpty() &&
            extraStoreInt <= 0 &&
            !hasForceOfflineExtra
        ) {
            return false
        }

        // Transient test flag (NEVER persisted to SharedPreferences) for live offline disk-boot verification
        if (hasForceOfflineExtra) {
            @Suppress("DEPRECATION")
            val rawExtra = intent.extras?.get("test_force_offline")
            forceOfflineForTest = when (rawExtra) {
                is Boolean -> rawExtra
                is String -> rawExtra.trim().equals("true", ignoreCase = true)
                else -> intent.getBooleanExtra("test_force_offline", false)
            }
            if (forceOfflineForTest && ::webView.isInitialized) {
                try {
                    // Clear Chromium RAM cache only (never touches persistent pos_offline_cache on disk)
                    webView.clearCache(false)
                } catch (_: Throwable) {
                }
            }
        } else if (rawOpenMode.isNotEmpty()) {
            forceOfflineForTest = false
        }

        // Explicit ADB/system intent resets any Manager PIN lockout cooldown cleanly
        pinGuard.reset()

        if (extraStoreInt in TerminalPrefs.VALID_STORE_NUMBERS) {
            prefs.setStoreNumber(extraStoreInt)
        }
        if (rawServerBase.startsWith("http://") || rawServerBase.startsWith("https://")) {
            prefs.setServerBase(rawServerBase)
            prefs.setCustomOverrideUrl("")
        }
        if (rawKdsStation.isNotEmpty()) {
            prefs.setKdsStation(rawKdsStation)
        }

        when (rawOpenMode) {
            "LOADER_PREVIEW" -> {
                val rawPhase = intent.getStringExtra("loader_phase")
                val phase = SurpriseLoaderMath.PhaseMode.parse(rawPhase)
                val customMsg = intent.getStringExtra("loader_message")?.trim().orEmpty()
                val msg = customMsg.ifEmpty {
                    when (phase) {
                        SurpriseLoaderMath.PhaseMode.YA_ESTA -> "¡Ya está! — Cargando Gavilan POS..."
                        SurpriseLoaderMath.PhaseMode.LOGO -> "Cargando Gavilan POS..."
                        else -> resolveLoaderMessageForCurrentMode()
                    }
                }
                mainHandler.removeCallbacks(hideLoaderSettledRunnable)
                loaderPreviewActive = true
                pinGateOverlay.visibility = View.GONE
                modeSelectorOverlay.visibility = View.GONE
                offlineOverlay.visibility = View.GONE
                applyImmersiveFullscreen()
                surpriseLoaderView.show(
                    message = msg,
                    subMessage = "Tacos Gavilan",
                    phaseMode = phase,
                    enableSafetyTimeout = false,
                    overlayMode = false
                )
                return true
            }
            "SELECTOR", "CONFIG", "SETUP" -> {
                loaderPreviewActive = false
                if (rawStation.isNotEmpty()) prefs.setStationId(rawStation)
                hideManagerPinGate()
                showServerSelectorDialog()
                return true
            }
            "POS", "CFD" -> {
                loaderPreviewActive = false
                val targetMode = if (rawOpenMode == "CFD") TerminalPrefs.MODE_CFD else TerminalPrefs.MODE_POS
                prefs.saveConfiguration(
                    modeConfigured = true,
                    deviceMode = targetMode,
                    kdsStation = prefs.getKdsStation(),
                    stationId = if (rawStation.isNotEmpty()) rawStation else prefs.getStationId(),
                    storeNumber = prefs.getStoreNumber(),
                    serverBase = prefs.getServerBase(),
                    customOverrideUrl = "",
                    kioskStationId = prefs.getKioskStationId()
                )
                prefs.setKioskTemporarilyPaused(false)
                guardian.applyGuardianPolicy(this, forceStartLockTask = false)
                hideAllNativeOverlays()
                loadConfiguredUrl()
                return true
            }
            "KIOSK", "KIOSCO" -> {
                loaderPreviewActive = false
                prefs.saveConfiguration(
                    modeConfigured = true,
                    deviceMode = TerminalPrefs.MODE_KIOSK,
                    kdsStation = prefs.getKdsStation(),
                    stationId = prefs.getStationId(),
                    storeNumber = prefs.getStoreNumber(),
                    serverBase = prefs.getServerBase(),
                    customOverrideUrl = "",
                    kioskStationId = if (rawStation.isNotEmpty()) rawStation else prefs.getKioskStationId()
                )
                prefs.setKioskTemporarilyPaused(false)
                guardian.applyGuardianPolicy(this, forceStartLockTask = false)
                hideAllNativeOverlays()
                loadConfiguredUrl()
                return true
            }
            "KDS", "KITCHEN", TerminalPrefs.STATION_DT_WINDOW, TerminalPrefs.STATION_DT_PREP -> {
                loaderPreviewActive = false
                val targetKdsStation = when {
                    rawOpenMode == TerminalPrefs.STATION_DT_WINDOW -> TerminalPrefs.STATION_DT_WINDOW
                    rawOpenMode == TerminalPrefs.STATION_DT_PREP -> TerminalPrefs.STATION_DT_PREP
                    rawKdsStation.isNotEmpty() -> TerminalPrefs.normalizeKdsStation(rawKdsStation)
                    rawOpenMode == "KITCHEN" -> TerminalPrefs.DEFAULT_KDS_STATION
                    else -> prefs.getKdsStation()
                }
                prefs.saveConfiguration(
                    modeConfigured = true,
                    deviceMode = TerminalPrefs.MODE_KDS,
                    kdsStation = targetKdsStation,
                    stationId = prefs.getStationId(),
                    storeNumber = prefs.getStoreNumber(),
                    serverBase = prefs.getServerBase(),
                    customOverrideUrl = "",
                    kioskStationId = prefs.getKioskStationId()
                )
                prefs.setKioskTemporarilyPaused(false)
                guardian.applyGuardianPolicy(this, forceStartLockTask = false)
                hideAllNativeOverlays()
                loadConfiguredUrl()
                return true
            }
            else -> {
                loaderPreviewActive = false
                if (rawStation.isNotEmpty()) prefs.setStationId(rawStation)
                if (rawKdsStation.isNotEmpty()) {
                    prefs.saveConfiguration(
                        modeConfigured = true,
                        deviceMode = TerminalPrefs.MODE_KDS,
                        kdsStation = TerminalPrefs.normalizeKdsStation(rawKdsStation),
                        stationId = prefs.getStationId(),
                        storeNumber = prefs.getStoreNumber(),
                        serverBase = prefs.getServerBase(),
                        customOverrideUrl = "",
                        kioskStationId = prefs.getKioskStationId()
                    )
                    prefs.setKioskTemporarilyPaused(false)
                    guardian.applyGuardianPolicy(this, forceStartLockTask = false)
                    hideAllNativeOverlays()
                    loadConfiguredUrl()
                    return true
                }
                if (
                    prefs.isModeConfigured() &&
                    (rawServerBase.isNotEmpty() || extraStoreInt > 0 || rawStation.isNotEmpty() || hasForceOfflineExtra)
                ) {
                    prefs.setKioskTemporarilyPaused(false)
                    guardian.applyGuardianPolicy(this, forceStartLockTask = false)
                    hideAllNativeOverlays()
                    loadConfiguredUrl()
                    return true
                }
            }
        }
        return false
    }

    private fun buildOfflineOverlay(): LinearLayout {
        return LinearLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#F8FAFC"))
            setPadding(dp(36), dp(36), dp(36), dp(36))
            visibility = View.GONE

            val card = LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER_HORIZONTAL
                background = roundedBox("#FFFFFF", "#E2E8F0", 1, 16)
                setPadding(dp(32), dp(28), dp(32), dp(28))
                layoutParams = LinearLayout.LayoutParams(
                    minOf(resources.displayMetrics.widthPixels - dp(48), dp(680)),
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
            }

            offlineTitle = TextView(this@MainActivity).apply {
                text = "Tacos Gavilan — Esperando servidor"
                textSize = 20f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#0F172A"))
                gravity = Gravity.CENTER
            }
            offlineMessage = TextView(this@MainActivity).apply {
                text = ""
                textSize = 14f
                setTextColor(Color.parseColor("#475569"))
                gravity = Gravity.CENTER
                setPadding(0, dp(12), 0, dp(24))
            }
            val btnRow = LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
            }
            val retryBtn = Button(this@MainActivity).apply {
                text = "Reintentar ahora"
                isAllCaps = false
                textSize = 14f
                setTypeface(null, Typeface.BOLD)
                background = roundedBox("#DC2626", null, 0, 10)
                setTextColor(Color.WHITE)
                setPadding(dp(22), dp(12), dp(22), dp(12))
                setOnClickListener { loadConfiguredUrl() }
            }
            val switchBtn = Button(this@MainActivity).apply {
                text = "Configurar Modo / Guardian"
                isAllCaps = false
                textSize = 14f
                setTypeface(null, Typeface.BOLD)
                background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
                setTextColor(Color.parseColor("#0F172A"))
                setPadding(dp(22), dp(12), dp(22), dp(12))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { leftMargin = dp(14) }
                setOnClickListener { showManagerPinGate() }
            }
            btnRow.addView(retryBtn)
            btnRow.addView(switchBtn)
            card.addView(offlineTitle)
            card.addView(offlineMessage)
            card.addView(btnRow)
            addView(card)
        }
    }

    private fun buildManagerPinGateOverlay(): FrameLayout {
        val backdrop = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#E6F8FAFC"))
            isClickable = true
            isFocusable = true
            visibility = View.GONE
        }

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 16)
            setPadding(dp(26), dp(24), dp(26), dp(22))
            layoutParams = FrameLayout.LayoutParams(dp(420), FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER)
        }

        val topHeader = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val badge = buildBrandLogoBadge(38)
        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(12)
            }
        }
        titleCol.addView(TextView(this).apply {
            text = "Gavilan Guardian — PIN de Gerente"
            textSize = 17f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
        })
        titleCol.addView(TextView(this).apply {
            text = "Autorizacion requerida para cambiar rol o pausar Kiosco"
            textSize = 12f
            setTextColor(Color.parseColor("#64748B"))
        })
        topHeader.addView(badge)
        topHeader.addView(titleCol)
        card.addView(topHeader)

        pinDotsView = TextView(this).apply {
            text = "- - - -"
            textSize = 24f
            setTypeface(Typeface.MONOSPACE, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
            gravity = Gravity.CENTER
            background = roundedBox("#F8FAFC", "#CBD5E1", 1, 10)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(16) }
        }
        card.addView(pinDotsView)

        pinErrorView = TextView(this).apply {
            text = ""
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#DC2626"))
            gravity = Gravity.CENTER
            visibility = View.INVISIBLE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dp(6)
                bottomMargin = dp(8)
            }
        }
        card.addView(pinErrorView)

        val rows = listOf(
            listOf("1", "2", "3"),
            listOf("4", "5", "6"),
            listOf("7", "8", "9"),
            listOf("BORRAR", "0", "ENTRAR")
        )

        rows.forEachIndexed { rIdx, keys ->
            val rowLayout = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { if (rIdx > 0) topMargin = dp(8) }
            }
            keys.forEachIndexed { cIdx, label ->
                val isSubmit = label == "ENTRAR"
                val isClear = label == "BORRAR"
                val keyBtn = Button(this).apply {
                    text = label
                    isAllCaps = false
                    textSize = if (isSubmit || isClear) 13f else 18f
                    setTypeface(null, Typeface.BOLD)
                    minHeight = dp(52)
                    minimumHeight = dp(52)
                    background = when {
                        isSubmit -> roundedBox("#DC2626", null, 0, 10)
                        isClear -> roundedBox("#F1F5F9", "#CBD5E1", 1, 10)
                        else -> roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
                    }
                    setTextColor(
                        when {
                            isSubmit -> Color.WHITE
                            isClear -> Color.parseColor("#475569")
                            else -> Color.parseColor("#0F172A")
                        }
                    )
                    layoutParams = LinearLayout.LayoutParams(0, dp(52), 1f).apply {
                        if (cIdx > 0) leftMargin = dp(8)
                    }
                    setOnClickListener { clickedView ->
                        playPinKeyFeedback(clickedView)
                        when (label) {
                            "BORRAR" -> {
                                if (pinBuffer.isNotEmpty()) {
                                    pinBuffer = pinBuffer.dropLast(1)
                                    updatePinDisplay()
                                }
                            }
                            "ENTRAR" -> submitManagerPin()
                            else -> {
                                if (pinBuffer.length < 8) {
                                    pinBuffer += label
                                    pinErrorView.visibility = View.INVISIBLE
                                    updatePinDisplay()
                                }
                            }
                        }
                    }
                }
                rowLayout.addView(keyBtn)
            }
            card.addView(rowLayout)
        }

        val cancelPinBtn = Button(this).apply {
            text = "Cancelar"
            isAllCaps = false
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#475569"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            minHeight = dp(44)
            minimumHeight = dp(44)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(44)
            ).apply { topMargin = dp(12) }
            setOnClickListener { hideManagerPinGate() }
        }
        card.addView(cancelPinBtn)

        backdrop.addView(card)
        return backdrop
    }

    private fun updatePinDisplay() {
        pinDotsView.text = if (pinBuffer.isEmpty()) {
            "- - - -"
        } else {
            pinBuffer.map { "*" }.joinToString(" ")
        }
    }

    private fun ensurePinToneGenerator(): ToneGenerator? {
        if (pinToneGenerator != null) return pinToneGenerator
        return try {
            ToneGenerator(AudioManager.STREAM_MUSIC, 70).also { pinToneGenerator = it }
        } catch (_: Throwable) {
            null
        }
    }

    private fun playPinKeyFeedback(view: View?, toneType: Int = ToneGenerator.TONE_PROP_BEEP, durationMs: Int = 35) {
        try {
            view?.playSoundEffect(SoundEffectConstants.CLICK)
            view?.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
        } catch (_: Throwable) {
        }
        try {
            ensurePinToneGenerator()?.startTone(toneType, durationMs)
        } catch (_: Throwable) {
        }
    }

    private fun submitManagerPin() {
        val remainingMs = pinGuard.getRemainingLockoutMs()
        if (remainingMs > 0L) {
            playPinKeyFeedback(null, ToneGenerator.TONE_PROP_NACK, 120)
            val remainingSec = ((remainingMs + 999L) / 1000L).coerceAtLeast(1L)
            pinBuffer = ""
            updatePinDisplay()
            pinErrorView.text = "Demasiados intentos fallidos. Espera ${remainingSec}s para reintentar."
            pinErrorView.visibility = View.VISIBLE
            return
        }

        if (prefs.verifyManagerPin(pinBuffer)) {
            playPinKeyFeedback(null, ToneGenerator.TONE_PROP_ACK, 65)
            pinGuard.reset()
            pinBuffer = ""
            pinErrorView.visibility = View.INVISIBLE
            pinGateOverlay.visibility = View.GONE
            showServerSelectorDialog()
        } else {
            playPinKeyFeedback(null, ToneGenerator.TONE_PROP_NACK, 120)
            val res = pinGuard.recordFailedAttempt()
            pinBuffer = ""
            updatePinDisplay()
            pinErrorView.text = if (res.lockedOut) {
                val sec = ((res.remainingLockoutMs + 999L) / 1000L).coerceAtLeast(1L)
                "Demasiados intentos (${res.maxAttempts}/${res.maxAttempts}). Bloqueado ${sec}s."
            } else {
                "PIN incorrecto (${res.failedAttempts}/${res.maxAttempts}). Verifica el codigo de gerente."
            }
            pinErrorView.visibility = View.VISIBLE
        }
    }

    fun showManagerPinGate() {
        hideSoftKeyboard()
        pinBuffer = ""
        updatePinDisplay()
        val remainingMs = pinGuard.getRemainingLockoutMs()
        if (remainingMs > 0L) {
            val sec = ((remainingMs + 999L) / 1000L).coerceAtLeast(1L)
            pinErrorView.text = "Bloqueo temporal activo. Espera ${sec}s para reintentar."
            pinErrorView.visibility = View.VISIBLE
        } else {
            pinErrorView.visibility = View.INVISIBLE
        }
        pinGateOverlay.visibility = View.VISIBLE
    }

    fun hideManagerPinGate() {
        pinBuffer = ""
        pinGateOverlay.visibility = View.GONE
        applyImmersiveFullscreen()
        webView.requestFocus()
    }

    private fun buildModeSelectorOverlay(): ScrollView {
        val scroll = ScrollView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#F8FAFC"))
            isFillViewport = true
            isClickable = true
            isFocusable = true
            visibility = View.GONE
        }

        modeSelectorOuter = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(14), dp(24), dp(14))
            isFocusableInTouchMode = true
            descendantFocusability = ViewGroup.FOCUS_BEFORE_DESCENDANTS
        }

        modeSelectorCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBox("#FFFFFF", "#E2E8F0", 1, 16)
            setPadding(dp(24), dp(18), dp(24), dp(18))
            layoutParams = LinearLayout.LayoutParams(
                computeSelectorCardWidth(),
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }
        val outer = modeSelectorOuter
        val card = modeSelectorCard

        // 1. Header Row (SM TEG Light Mode + Gavilan Guardian Status Pill)
        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val logoBadge = buildBrandLogoBadge(46)

        val titleBlock = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(14)
                rightMargin = dp(12)
            }
        }
        titleBlock.addView(TextView(this).apply {
            text = "Tacos Gavilan — Configurar Dispositivo"
            textSize = 20f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
        })
        titleBlock.addView(TextView(this).apply {
            text = "Elige uno de los 6 roles nativos (5 toques en esquina superior izquierda + PIN para Gavilan Guardian)"
            textSize = 12.5f
            setTextColor(Color.parseColor("#64748B"))
            setPadding(0, dp(2), 0, 0)
        })

        val rightBadges = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.END
        }
        guardianStatusPill = TextView(this).apply {
            text = "Gavilan Guardian | Modo Estandar | v${BuildConfig.VERSION_NAME}"
            textSize = 11.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#475569"))
            background = roundedBox("#F1F5F9", "#CBD5E1", 1, 8)
            setPadding(dp(10), dp(4), dp(10), dp(4))
        }
        deviceStatusBadge = TextView(this).apply {
            text = "Android 14"
            textSize = 11f
            setTypeface(Typeface.MONOSPACE, Typeface.NORMAL)
            setTextColor(Color.parseColor("#64748B"))
            setPadding(dp(2), dp(4), dp(2), 0)
        }
        rightBadges.addView(guardianStatusPill)
        rightBadges.addView(deviceStatusBadge)

        headerRow.addView(logoBadge)
        headerRow.addView(titleBlock)
        headerRow.addView(rightBadges)
        card.addView(headerRow)

        card.addView(View(this).apply {
            setBackgroundColor(Color.parseColor("#E2E8F0"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(1)
            ).apply {
                topMargin = dp(12)
                bottomMargin = dp(14)
            }
        })

        // 2. 3x2 Role Selection Grid (6 Native Roles)
        val modesRow1 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            isBaselineAligned = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }
        posCardRefs = buildRoleCard(
            roleTag = "MODO CAJA",
            title = "CAJA POS PRO",
            description = "Cobro, pre-modificadores, impresora 80mm y cajon RJ12",
            onSelect = {
                hideSoftKeyboard()
                draftRoleChoice = RoleChoice.POS
                refreshModeSelectorUi()
            }
        )
        posCardRefs.box.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
            rightMargin = dp(6)
        }

        kdsKitchenCardRefs = buildRoleCard(
            roleTag = "COCINA GENERAL",
            title = "KDS COCINA",
            description = "Comandas FIFO, All-Day agrupado, Bump Bar y estaciones",
            onSelect = {
                hideSoftKeyboard()
                draftRoleChoice = RoleChoice.KDS_KITCHEN
                refreshModeSelectorUi()
            }
        )
        kdsKitchenCardRefs.box.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
            leftMargin = dp(6)
            rightMargin = dp(6)
        }

        dtWindowCardRefs = buildRoleCard(
            roleTag = "DRIVE-THRU KDS 1",
            title = "DRIVE-THRU VENTANILLA (KDS 1)",
            description = "Cola de autos, cronometro SOS, Pull Forward y entrega",
            onSelect = {
                hideSoftKeyboard()
                draftRoleChoice = RoleChoice.DT_WINDOW
                refreshModeSelectorUi()
            }
        )
        dtWindowCardRefs.box.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
            leftMargin = dp(6)
        }

        modesRow1.addView(posCardRefs.box)
        modesRow1.addView(kdsKitchenCardRefs.box)
        modesRow1.addView(dtWindowCardRefs.box)
        card.addView(modesRow1)

        val modesRow2 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            isBaselineAligned = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
        }
        dtPrepCardRefs = buildRoleCard(
            roleTag = "DRIVE-THRU KDS 2",
            title = "DRIVE-THRU COCINA (KDS 2)",
            description = "Preparacion y empaque Drive-Thru sincronizado en vivo",
            onSelect = {
                hideSoftKeyboard()
                draftRoleChoice = RoleChoice.DT_PREP
                refreshModeSelectorUi()
            }
        )
        dtPrepCardRefs.box.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
            rightMargin = dp(6)
        }

        cfdCardRefs = buildRoleCard(
            roleTag = "DISPLAY CLIENTE",
            title = "PANTALLA CLIENTE (CFD)",
            description = "Total en vivo, ahorros EBT y puntos Gavilan Rewards",
            onSelect = {
                hideSoftKeyboard()
                draftRoleChoice = RoleChoice.CFD
                refreshModeSelectorUi()
            }
        )
        cfdCardRefs.box.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
            leftMargin = dp(6)
            rightMargin = dp(6)
        }

        kioskCardRefs = buildRoleCard(
            roleTag = "AUTO-SERVICIO",
            title = "KIOSCO AUTO-PEDIDO",
            description = "Auto-pedido tactil bilingue, modificadores y pago tarjeta",
            onSelect = {
                hideSoftKeyboard()
                draftRoleChoice = RoleChoice.KIOSK
                refreshModeSelectorUi()
            }
        )
        kioskCardRefs.box.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
            leftMargin = dp(6)
        }

        modesRow2.addView(dtPrepCardRefs.box)
        modesRow2.addView(cfdCardRefs.box)
        modesRow2.addView(kioskCardRefs.box)
        card.addView(modesRow2)

        // 3A. KDS Kitchen Stations Section
        kdsStationSection = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBox("#F8FAFC", "#E2E8F0", 1, 12)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
        }
        kdsStationSection.addView(buildFieldLabel("ESTACION DE COCINA (KDS)"))

        val kdsBtnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        kdsStationButtons.clear()
        TerminalPrefs.KITCHEN_KDS_STATIONS.forEachIndexed { idx, option ->
            val btn = Button(this).apply {
                text = option.label
                isAllCaps = false
                textSize = 13f
                setTypeface(null, Typeface.BOLD)
                minHeight = dp(40)
                minimumHeight = dp(40)
                setPadding(dp(8), dp(6), dp(8), dp(6))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx > 0) leftMargin = dp(8)
                }
                setOnClickListener {
                    hideSoftKeyboard()
                    draftKdsKitchenStation = option.code
                    refreshModeSelectorUi()
                }
            }
            kdsStationButtons[option.code] = btn
            kdsBtnRow.addView(btn)
        }
        kdsStationSection.addView(kdsBtnRow)
        card.addView(kdsStationSection)

        // 3B. POS / CFD Linked Register Station Section
        posStationSection = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBox("#F8FAFC", "#E2E8F0", 1, 12)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
        }
        posStationLabel = buildFieldLabel("ESTACION DE CAJA (POS)")
        posStationSection.addView(posStationLabel)

        val posBtnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        val posPresetScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val posPresetsInner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        posPresetButtons.clear()
        TerminalPrefs.POS_STATION_PRESETS.forEachIndexed { idx, (code, label) ->
            val btn = Button(this).apply {
                text = label
                isAllCaps = false
                textSize = 12.5f
                setTypeface(null, Typeface.BOLD)
                minWidth = dp(64)
                minimumWidth = dp(64)
                minHeight = dp(38)
                minimumHeight = dp(38)
                setPadding(dp(10), dp(5), dp(10), dp(5))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    if (idx > 0) leftMargin = dp(6)
                }
                setOnClickListener {
                    hideSoftKeyboard()
                    draftPosStation = code
                    if (posStationInput.text.toString() != code) {
                        isPopulatingSelector = true
                        posStationInput.setText(code)
                        isPopulatingSelector = false
                    }
                    refreshModeSelectorUi()
                }
            }
            posPresetButtons[code] = btn
            posPresetsInner.addView(btn)
        }
        posPresetScroll.addView(posPresetsInner)
        posBtnRow.addView(posPresetScroll)
        posStationInput = EditText(this).apply {
            hint = "caja_1"
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            textSize = 13f
            setTextColor(Color.parseColor("#0F172A"))
            setHintTextColor(Color.parseColor("#94A3B8"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(dp(150), dp(38)).apply {
                leftMargin = dp(10)
            }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (isPopulatingSelector) return
                    draftPosStation = TerminalPrefs.normalizeStationId(s?.toString())
                    refreshPosPresetStylesOnly()
                    updateUrlPreview()
                }
            })
        }
        posBtnRow.addView(posStationInput)
        posStationSection.addView(posBtnRow)
        card.addView(posStationSection)

        // 3C. Kiosk Auto-Pedido Station Section
        kioskStationSection = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBox("#F8FAFC", "#E2E8F0", 1, 12)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
            visibility = View.GONE
        }
        kioskStationSection.addView(buildFieldLabel("ESTACION DE KIOSCO AUTO-PEDIDO"))

        val kioskBtnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        kioskPresetButtons.clear()
        TerminalPrefs.KIOSK_STATION_PRESETS.forEachIndexed { idx, (code, label) ->
            val btn = Button(this).apply {
                text = label
                isAllCaps = false
                textSize = 13f
                setTypeface(null, Typeface.BOLD)
                minHeight = dp(40)
                minimumHeight = dp(40)
                setPadding(dp(14), dp(6), dp(14), dp(6))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    if (idx > 0) leftMargin = dp(8)
                }
                setOnClickListener {
                    hideSoftKeyboard()
                    draftKioskStation = code
                    if (kioskStationInput.text.toString() != code) {
                        isPopulatingSelector = true
                        kioskStationInput.setText(code)
                        isPopulatingSelector = false
                    }
                    refreshModeSelectorUi()
                }
            }
            kioskPresetButtons[code] = btn
            kioskBtnRow.addView(btn)
        }
        kioskStationInput = EditText(this).apply {
            hint = "kiosk_1"
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            textSize = 13.5f
            setTextColor(Color.parseColor("#0F172A"))
            setHintTextColor(Color.parseColor("#94A3B8"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f).apply {
                leftMargin = dp(10)
            }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (isPopulatingSelector) return
                    draftKioskStation = TerminalPrefs.normalizeStationId(
                        s?.toString(),
                        TerminalPrefs.DEFAULT_KIOSK_STATION_ID
                    )
                    refreshKioskPresetStylesOnly()
                    updateUrlPreview()
                }
            })
        }
        kioskBtnRow.addView(kioskStationInput)
        kioskStationSection.addView(kioskBtnRow)
        card.addView(kioskStationSection)

        // 3D. Drive-Thru 2-KDS Active Info Strip
        dtInfoSection = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBox("#FEF2F2", "#FECACA", 1, 12)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
            visibility = View.GONE
        }
        dtInfoTitle = TextView(this).apply {
            text = ""
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#B91C1C"))
        }
        dtInfoSubtitle = TextView(this).apply {
            text = ""
            textSize = 12f
            setTextColor(Color.parseColor("#7F1D1D"))
            setPadding(0, dp(2), 0, 0)
        }
        dtInfoSection.addView(dtInfoTitle)
        dtInfoSection.addView(dtInfoSubtitle)
        card.addView(dtInfoSection)

        // 4. Store Selector + Server Preset Row
        val configRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
        }

        val storeCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.85f).apply {
                rightMargin = dp(10)
            }
        }
        storeCol.addView(buildFieldLabel("SUCURSAL (1 - 16)"))

        val spinnerContainer = FrameLayout(this).apply {
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(44)
            ).apply { topMargin = dp(6) }
        }
        val storeLabels = TerminalPrefs.STORE_OPTIONS.map { it.label }
        val storeAdapter = object : ArrayAdapter<String>(
            this,
            android.R.layout.simple_spinner_item,
            storeLabels
        ) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val tv = super.getView(position, convertView, parent) as TextView
                tv.setTextColor(Color.parseColor("#0F172A"))
                tv.textSize = 14f
                tv.setTypeface(null, Typeface.BOLD)
                tv.setPadding(dp(12), dp(8), dp(12), dp(8))
                return tv
            }

            override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View {
                val tv = super.getDropDownView(position, convertView, parent) as TextView
                tv.setBackgroundColor(Color.WHITE)
                tv.setTextColor(Color.parseColor("#0F172A"))
                tv.textSize = 14f
                tv.setPadding(dp(14), dp(12), dp(14), dp(12))
                return tv
            }
        }
        storeAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        storeSpinner = Spinner(this).apply {
            adapter = storeAdapter
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                    if (isPopulatingSelector) return
                    draftStoreNumber = TerminalPrefs.STORE_OPTIONS.getOrNull(position)?.number
                        ?: TerminalPrefs.DEFAULT_STORE_NUMBER
                    updateUrlPreview()
                }

                override fun onNothingSelected(parent: AdapterView<*>?) {}
            }
        }
        spinnerContainer.addView(storeSpinner)
        storeCol.addView(spinnerContainer)

        val serverCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.35f).apply {
                leftMargin = dp(10)
            }
        }
        serverCol.addView(buildFieldLabel("SERVIDOR DESTINO"))

        val presetRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(6) }
        }
        presetLocalBtn = Button(this).apply {
            text = "PC Local 192.168.0.204:3000"
            isAllCaps = false
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            minHeight = dp(44)
            minimumHeight = dp(44)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f).apply { rightMargin = dp(6) }
            setOnClickListener {
                hideSoftKeyboard()
                draftServerBase = BuildConfig.DEFAULT_LOCAL_BASE
                clearCustomOverrideField()
                refreshModeSelectorUi()
            }
        }
        presetCloudBtn = Button(this).apply {
            text = "Nube Vercel tacosgavilan.vercel.app"
            isAllCaps = false
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            minHeight = dp(44)
            minimumHeight = dp(44)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f).apply { leftMargin = dp(6) }
            setOnClickListener {
                hideSoftKeyboard()
                draftServerBase = BuildConfig.DEFAULT_CLOUD_BASE
                clearCustomOverrideField()
                refreshModeSelectorUi()
            }
        }
        presetRow.addView(presetLocalBtn)
        presetRow.addView(presetCloudBtn)
        serverCol.addView(presetRow)

        configRow.addView(storeCol)
        configRow.addView(serverCol)
        card.addView(configRow)

        // 5. Gavilan Guardian Admin & Enhanced Telemetry Bar
        val guardianBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = roundedBox("#F8FAFC", "#E2E8F0", 1, 10)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
        }

        val guardianInfoCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        guardianInfoCol.addView(buildFieldLabel("GAVILAN GUARDIAN — SEGURIDAD Y TELEMETRIA"))
        guardianTelemetryLine = TextView(this).apply {
            text = ""
            textSize = 12f
            setTextColor(Color.parseColor("#334155"))
            setPadding(0, dp(3), 0, 0)
        }
        guardianInfoCol.addView(guardianTelemetryLine)
        defaultPinWarningBadge = TextView(this).apply {
            text = "ALERTA: PIN de fabrica activo — Cambia el PIN de Gerente"
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#92400E"))
            background = roundedBox("#FFFBEB", "#F59E0B", 1, 6)
            setPadding(dp(8), dp(3), dp(8), dp(3))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(5) }
        }
        guardianInfoCol.addView(defaultPinWarningBadge)

        allowAdbCheckBox = CheckBox(this).apply {
            text = "Permitir ADB (Recomendado)"
            textSize = 12.5f
            setTextColor(Color.parseColor("#0F172A"))
            setPadding(dp(4), 0, dp(12), 0)
            setOnCheckedChangeListener { _, isChecked ->
                if (isPopulatingSelector) return@setOnCheckedChangeListener
                prefs.setAllowAdbDebugging(isChecked)
                guardian.applyGuardianPolicy(this@MainActivity, forceStartLockTask = false)
                refreshGuardianTelemetry()
                val msg = if (isChecked) {
                    "Depuracion ADB permitida (Modo Seguro)"
                } else {
                    "Modo Produccion Estricto: ADB bloqueado por Device Owner"
                }
                Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
            }
        }

        val clearCacheBtn = Button(this).apply {
            text = "Limpiar Cache"
            isAllCaps = false
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 8)
            minHeight = dp(36)
            minimumHeight = dp(36)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { rightMargin = dp(8) }
            setOnClickListener {
                clearWebViewCache(reloadAfter = prefs.isModeConfigured())
                Toast.makeText(this@MainActivity, "Cache WebView limpiada", Toast.LENGTH_SHORT).show()
            }
        }

        val changePinBtn = Button(this).apply {
            text = "Cambiar PIN"
            isAllCaps = false
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 8)
            minHeight = dp(36)
            minimumHeight = dp(36)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            setOnClickListener { showChangePinDialog() }
        }

        guardianBar.addView(guardianInfoCol)
        guardianBar.addView(allowAdbCheckBox)
        guardianBar.addView(clearCacheBtn)
        guardianBar.addView(changePinBtn)
        card.addView(guardianBar)

        // 6. Optional Custom Override URL + Live URL Preview
        val overrideHeaderRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
        }
        overrideHeaderRow.addView(buildFieldLabel("URL PERSONALIZADA OPCIONAL (DEJAR VACIO PARA AUTOMATICO)").apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })
        clearOverrideLink = TextView(this).apply {
            text = "Limpiar URL"
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#DC2626"))
            setPadding(dp(8), dp(2), dp(4), dp(2))
            visibility = View.GONE
            setOnClickListener {
                clearCustomOverrideField()
                refreshModeSelectorUi()
            }
        }
        overrideHeaderRow.addView(clearOverrideLink)
        card.addView(overrideHeaderRow)

        customOverrideInput = EditText(this).apply {
            hint = "Opcional: http://192.168.0.204:3000/gavilan-pos/kds?mode=DT_WINDOW&station=DT_WINDOW&store=14"
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            textSize = 13f
            setTextColor(Color.parseColor("#0F172A"))
            setHintTextColor(Color.parseColor("#94A3B8"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(40)
            ).apply { topMargin = dp(6) }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (isPopulatingSelector) return
                    refreshServerPresetStylesOnly()
                    updateUrlPreview()
                }
            })
        }
        card.addView(customOverrideInput)

        urlPreviewText = TextView(this).apply {
            text = ""
            textSize = 12f
            setTypeface(Typeface.MONOSPACE, Typeface.NORMAL)
            setTextColor(Color.parseColor("#334155"))
            background = roundedBox("#F1F5F9", "#E2E8F0", 1, 8)
            setPadding(dp(12), dp(7), dp(12), dp(7))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        card.addView(urlPreviewText)

        // 7. Footer Action Buttons
        val footerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(14) }
        }

        val exitKioskBtn = Button(this).apply {
            text = "Salir a Android (Pausar Kiosko)"
            isAllCaps = false
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            minHeight = dp(46)
            minimumHeight = dp(46)
            setPadding(dp(16), dp(8), dp(16), dp(8))
            setOnClickListener {
                hideSoftKeyboard()
                pauseKioskTemporarily()
                refreshGuardianTelemetry()
                // Give Android 14 ActivityTaskManager ~180ms to complete stopLockTask()
                // before switching to the stock Android Home desktop.
                mainHandler.postDelayed({ exitToAndroidLauncher() }, 180L)
            }
        }

        val androidSettingsBtn = Button(this).apply {
            text = "Ajustes Android"
            isAllCaps = false
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            background = roundedBox("#F8FAFC", "#CBD5E1", 1, 10)
            minHeight = dp(46)
            minimumHeight = dp(46)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { leftMargin = dp(8) }
            setOnClickListener {
                hideSoftKeyboard()
                pauseKioskTemporarily()
                refreshGuardianTelemetry()
                // Give Android 14 ActivityTaskManager ~180ms to complete stopLockTask()
                // before opening Android System Settings.
                mainHandler.postDelayed({
                    try {
                        startActivity(
                            Intent(android.provider.Settings.ACTION_SETTINGS)
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        )
                    } catch (_: Throwable) {
                        exitToAndroidLauncher()
                    }
                }, 180L)
            }
        }

        val spacer = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, dp(1), 1f)
        }

        cancelSetupBtn = Button(this).apply {
            text = "Cancelar"
            isAllCaps = false
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#475569"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            minHeight = dp(46)
            minimumHeight = dp(46)
            setPadding(dp(18), dp(8), dp(18), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { rightMargin = dp(12) }
            setOnClickListener {
                hideSoftKeyboard()
                hideAllNativeOverlays()
            }
        }

        startTerminalBtn = Button(this).apply {
            text = "Iniciar Terminal"
            isAllCaps = false
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.WHITE)
            background = roundedBox("#DC2626", null, 0, 10)
            minHeight = dp(46)
            minimumHeight = dp(46)
            minWidth = dp(210)
            setPadding(dp(26), dp(8), dp(26), dp(8))
            setOnClickListener { commitModeSelectionAndStart() }
        }

        footerRow.addView(exitKioskBtn)
        footerRow.addView(androidSettingsBtn)
        footerRow.addView(spacer)
        footerRow.addView(cancelSetupBtn)
        footerRow.addView(startTerminalBtn)
        card.addView(footerRow)

        outer.addView(card)
        scroll.addView(outer)
        return scroll
    }

    private fun buildRoleCard(
        roleTag: String,
        title: String,
        description: String,
        onSelect: () -> Unit
    ): RoleCardRefs {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            minimumHeight = dp(92)
            setPadding(dp(14), dp(11), dp(14), dp(11))
            isClickable = true
            isFocusable = true
            setOnClickListener { onSelect() }
        }

        val topRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val roleBadge = TextView(this).apply {
            text = roleTag
            textSize = 10f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(7), dp(3), dp(7), dp(3))
        }

        val gap = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, dp(1), 1f)
        }

        val statusBadge = TextView(this).apply {
            text = "DISPONIBLE"
            textSize = 10f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(7), dp(3), dp(7), dp(3))
        }

        topRow.addView(roleBadge)
        topRow.addView(gap)
        topRow.addView(statusBadge)

        val titleView = TextView(this).apply {
            text = title
            textSize = 14.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
            setPadding(0, dp(7), 0, dp(3))
        }

        val descView = TextView(this).apply {
            text = description
            textSize = 12f
            setTextColor(Color.parseColor("#475569"))
        }

        box.addView(topRow)
        box.addView(titleView)
        box.addView(descView)
        return RoleCardRefs(box, roleBadge, statusBadge)
    }

    private fun buildFieldLabel(textValue: String): TextView {
        return TextView(this).apply {
            text = textValue
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#64748B"))
        }
    }

    private fun showChangePinDialog() {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(16), dp(24), dp(8))
        }
        val currentPinInput = EditText(this).apply {
            hint = "PIN actual de gerente"
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            setTextColor(Color.parseColor("#0F172A"))
            setHintTextColor(Color.parseColor("#94A3B8"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        val newPinInput = EditText(this).apply {
            hint = "Nuevo PIN (4 a 8 digitos)"
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            setTextColor(Color.parseColor("#0F172A"))
            setHintTextColor(Color.parseColor("#94A3B8"))
            background = roundedBox("#FFFFFF", "#CBD5E1", 1, 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
        }
        layout.addView(currentPinInput)
        layout.addView(newPinInput)

        AlertDialog.Builder(this)
            .setTitle("Gavilan Guardian — Cambiar PIN Gerente")
            .setView(layout)
            .setPositiveButton("Guardar PIN") { _, _ ->
                val remainingMs = pinGuard.getRemainingLockoutMs()
                if (remainingMs > 0L) {
                    val sec = ((remainingMs + 999L) / 1000L).coerceAtLeast(1L)
                    Toast.makeText(this, "Demasiados intentos. Espera ${sec}s.", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                val curr = currentPinInput.text.toString().trim()
                val next = newPinInput.text.toString().trim()
                if (!prefs.verifyManagerPin(curr)) {
                    pinGuard.recordFailedAttempt()
                    Toast.makeText(this, "PIN actual incorrecto", Toast.LENGTH_SHORT).show()
                } else if (!TerminalPrefs.isValidPinFormat(next)) {
                    Toast.makeText(this, "El nuevo PIN debe tener 4 a 8 digitos", Toast.LENGTH_SHORT).show()
                } else {
                    pinGuard.reset()
                    prefs.setManagerPin(next)
                    refreshGuardianTelemetry()
                    Toast.makeText(this, "PIN de Gerente actualizado correctamente", Toast.LENGTH_SHORT).show()
                }
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private fun clearCustomOverrideField() {
        isPopulatingSelector = true
        customOverrideInput.setText("")
        isPopulatingSelector = false
    }

    private fun hideSoftKeyboard() {
        try {
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            currentFocus?.let { view ->
                imm?.hideSoftInputFromWindow(view.windowToken, 0)
                view.clearFocus()
            }
        } catch (_: Throwable) {
        }
    }

    private fun applyRoleCardStyle(refs: RoleCardRefs, selected: Boolean) {
        if (selected) {
            refs.box.background = roundedBox("#FEF2F2", "#DC2626", 2, 14)
            refs.roleBadge.background = roundedBox("#FEE2E2", null, 0, 6)
            refs.roleBadge.setTextColor(Color.parseColor("#B91C1C"))
            refs.statusBadge.text = "ACTIVO"
            refs.statusBadge.background = roundedBox("#DC2626", null, 0, 6)
            refs.statusBadge.setTextColor(Color.WHITE)
        } else {
            refs.box.background = roundedBox("#FFFFFF", "#CBD5E1", 1, 14)
            refs.roleBadge.background = roundedBox("#F1F5F9", null, 0, 6)
            refs.roleBadge.setTextColor(Color.parseColor("#475569"))
            refs.statusBadge.text = "ELEGIR"
            refs.statusBadge.background = roundedBox("#F1F5F9", null, 0, 6)
            refs.statusBadge.setTextColor(Color.parseColor("#64748B"))
        }
    }

    private fun resolveDraftDeviceMode(): String = when (draftRoleChoice) {
        RoleChoice.POS -> TerminalPrefs.MODE_POS
        RoleChoice.CFD -> TerminalPrefs.MODE_CFD
        RoleChoice.KIOSK -> TerminalPrefs.MODE_KIOSK
        RoleChoice.KDS_KITCHEN, RoleChoice.DT_WINDOW, RoleChoice.DT_PREP -> TerminalPrefs.MODE_KDS
    }

    private fun resolveDraftKdsStation(): String = when (draftRoleChoice) {
        RoleChoice.DT_WINDOW -> TerminalPrefs.STATION_DT_WINDOW
        RoleChoice.DT_PREP -> TerminalPrefs.STATION_DT_PREP
        else -> draftKdsKitchenStation
    }

    private fun refreshPosPresetStylesOnly() {
        val current = TerminalPrefs.normalizeStationId(draftPosStation)
        posPresetButtons.forEach { (code, btn) ->
            val selected = current.equals(code, ignoreCase = true)
            if (selected) {
                btn.background = roundedBox("#DC2626", null, 0, 10)
                btn.setTextColor(Color.WHITE)
            } else {
                btn.background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
                btn.setTextColor(Color.parseColor("#334155"))
            }
        }
    }

    private fun refreshKioskPresetStylesOnly() {
        val current = TerminalPrefs.normalizeStationId(draftKioskStation, TerminalPrefs.DEFAULT_KIOSK_STATION_ID)
        kioskPresetButtons.forEach { (code, btn) ->
            val selected = current.equals(code, ignoreCase = true)
            if (selected) {
                btn.background = roundedBox("#DC2626", null, 0, 10)
                btn.setTextColor(Color.WHITE)
            } else {
                btn.background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
                btn.setTextColor(Color.parseColor("#334155"))
            }
        }
    }

    private fun refreshServerPresetStylesOnly() {
        val hasOverride = customOverrideInput.text.toString().trim().isNotEmpty()
        clearOverrideLink.visibility = if (hasOverride) View.VISIBLE else View.GONE

        val isLocal = !hasOverride && draftServerBase.equals(BuildConfig.DEFAULT_LOCAL_BASE, ignoreCase = true)
        val isCloud = !hasOverride && draftServerBase.equals(BuildConfig.DEFAULT_CLOUD_BASE, ignoreCase = true)

        if (isLocal) {
            presetLocalBtn.background = roundedBox("#DC2626", null, 0, 10)
            presetLocalBtn.setTextColor(Color.WHITE)
        } else {
            presetLocalBtn.background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            presetLocalBtn.setTextColor(Color.parseColor("#334155"))
        }

        if (isCloud) {
            presetCloudBtn.background = roundedBox("#DC2626", null, 0, 10)
            presetCloudBtn.setTextColor(Color.WHITE)
        } else {
            presetCloudBtn.background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
            presetCloudBtn.setTextColor(Color.parseColor("#334155"))
        }
    }

    private fun refreshGuardianTelemetry() {
        val localIp = bridge.detectLocalIpv4().ifEmpty { "Sin IP LAN" }
        val usbCount = bridge.countAllUsbDevices()
        val usbPrinters = bridge.findUsbPrinters().size
        val status = guardian.buildGuardianStatusJson(localIp, usbCount, usbPrinters)

        val isOwner = status.optBoolean("isDeviceOwner", false)
        val isLockTask = status.optBoolean("isLockTaskActive", false)
        val statusBarBlocked = status.optBoolean("statusBarDisabled", false)
        val netType = status.optString("networkType", "NONE")
        val freeRamMb = status.optLong("freeRamMb", 0L)
        val totalRamMb = status.optLong("totalRamMb", 0L)
        val adbAllowed = status.optBoolean("allowAdbDebugging", true)
        val batteryPct = status.optInt("batteryPercent", -1)
        val chargingState = status.optString("chargingState", "NO_BATTERY_DC")
        val thermalStatus = status.optString("thermalStatus", "NORMAL")

        if (isOwner) {
            guardianStatusPill.text = "Gavilan Guardian | Device Owner: ACTIVO | v${BuildConfig.VERSION_NAME}"
            guardianStatusPill.background = roundedBox("#ECFDF5", "#10B981", 1, 8)
            guardianStatusPill.setTextColor(Color.parseColor("#047857"))
        } else {
            guardianStatusPill.text = "Gavilan Guardian | Modo Estandar | v${BuildConfig.VERSION_NAME}"
            guardianStatusPill.background = roundedBox("#F1F5F9", "#CBD5E1", 1, 8)
            guardianStatusPill.setTextColor(Color.parseColor("#475569"))
        }

        val modelName = (Build.MODEL ?: "Android").trim()
        deviceStatusBadge.text = "$modelName | $netType | $localIp"

        val kioskStateLabel = if (isLockTask) "Bloqueado" else "Pausado"
        val barStateLabel = if (statusBarBlocked) "Oculta" else "Visible"
        val adbStateLabel = if (adbAllowed) "Habilitado" else "Bloqueado"
        val powerLabel = if (batteryPct >= 0) "$batteryPct% ($chargingState)" else "12V DC ($chargingState)"
        guardianTelemetryLine.text =
            "Kiosco: $kioskStateLabel | Barra: $barStateLabel | ADB: $adbStateLabel | RAM: ${freeRamMb}/${totalRamMb} MB | Energia: $powerLabel | Termico: $thermalStatus | USB: $usbCount"

        if (prefs.hasCustomManagerPin()) {
            defaultPinWarningBadge.text = "PIN de Gerente personalizado activo"
            defaultPinWarningBadge.background = roundedBox("#ECFDF5", "#10B981", 1, 6)
            defaultPinWarningBadge.setTextColor(Color.parseColor("#047857"))
        } else {
            defaultPinWarningBadge.text = "ALERTA: PIN de fabrica activo — Cambia el PIN de Gerente"
            defaultPinWarningBadge.background = roundedBox("#FFFBEB", "#F59E0B", 1, 6)
            defaultPinWarningBadge.setTextColor(Color.parseColor("#92400E"))
        }
    }

    private fun updateUrlPreview() {
        val resolved = TerminalPrefs.buildTargetUrl(
            deviceMode = resolveDraftDeviceMode(),
            kdsStation = resolveDraftKdsStation(),
            stationId = draftPosStation,
            storeNumber = draftStoreNumber,
            serverBase = draftServerBase,
            customOverrideUrl = customOverrideInput.text.toString().trim(),
            kioskStationId = draftKioskStation
        )
        urlPreviewText.text = "URL destino: $resolved"
    }

    private fun refreshModeSelectorUi() {
        applyRoleCardStyle(posCardRefs, draftRoleChoice == RoleChoice.POS)
        applyRoleCardStyle(kdsKitchenCardRefs, draftRoleChoice == RoleChoice.KDS_KITCHEN)
        applyRoleCardStyle(dtWindowCardRefs, draftRoleChoice == RoleChoice.DT_WINDOW)
        applyRoleCardStyle(dtPrepCardRefs, draftRoleChoice == RoleChoice.DT_PREP)
        applyRoleCardStyle(cfdCardRefs, draftRoleChoice == RoleChoice.CFD)
        applyRoleCardStyle(kioskCardRefs, draftRoleChoice == RoleChoice.KIOSK)

        val showPosOrCfd = draftRoleChoice == RoleChoice.POS || draftRoleChoice == RoleChoice.CFD
        posStationSection.visibility = if (showPosOrCfd) View.VISIBLE else View.GONE
        if (draftRoleChoice == RoleChoice.CFD) {
            posStationLabel.text = "CAJA VINCULADA PARA PANTALLA CLIENTE (CFD)"
        } else {
            posStationLabel.text = "ESTACION DE CAJA (POS)"
        }

        kdsStationSection.visibility = if (draftRoleChoice == RoleChoice.KDS_KITCHEN) View.VISIBLE else View.GONE
        kioskStationSection.visibility = if (draftRoleChoice == RoleChoice.KIOSK) View.VISIBLE else View.GONE

        when (draftRoleChoice) {
            RoleChoice.DT_WINDOW -> {
                dtInfoSection.visibility = View.VISIBLE
                dtInfoTitle.text = "DRIVE-THRU PANTALLA 1 — VENTANILLA / COLA DE AUTOS (DT_WINDOW)"
                dtInfoSubtitle.text = "Muestra cola de autos FIFO, cronometro SOS, estado de pago, avance en vivo de Cocina DT (Pantalla 2), Pull Forward y atajos USB Bump Bar."
            }
            RoleChoice.DT_PREP -> {
                dtInfoSection.visibility = View.VISIBLE
                dtInfoTitle.text = "DRIVE-THRU PANTALLA 2 — COCINA Y EMPAQUE DRIVE-THRU (DT_PREP)"
                dtInfoSubtitle.text = "Comandas Drive-Thru prioritarias con toque por platillo sincronizado con Ventanilla (Pantalla 1), contador All-Day y soporte USB Bump Bar."
            }
            else -> {
                dtInfoSection.visibility = View.GONE
            }
        }

        kdsStationButtons.forEach { (code, btn) ->
            val selected = draftKdsKitchenStation == code
            if (selected) {
                btn.background = roundedBox("#DC2626", null, 0, 10)
                btn.setTextColor(Color.WHITE)
            } else {
                btn.background = roundedBox("#FFFFFF", "#CBD5E1", 1, 10)
                btn.setTextColor(Color.parseColor("#334155"))
            }
        }

        refreshPosPresetStylesOnly()
        refreshKioskPresetStylesOnly()
        refreshServerPresetStylesOnly()
        updateUrlPreview()
    }

    private fun commitModeSelectionAndStart() {
        hideSoftKeyboard()

        val rawOverride = customOverrideInput.text.toString().trim()
        if (rawOverride.isNotEmpty() &&
            !rawOverride.startsWith("http://") &&
            !rawOverride.startsWith("https://")
        ) {
            Toast.makeText(
                this,
                "La URL personalizada debe comenzar con http:// o https://",
                Toast.LENGTH_LONG
            ).show()
            return
        }

        val resolvedPosStation = TerminalPrefs.normalizeStationId(posStationInput.text.toString())
        val resolvedKioskStation = TerminalPrefs.normalizeStationId(
            kioskStationInput.text.toString(),
            TerminalPrefs.DEFAULT_KIOSK_STATION_ID
        )
        prefs.saveConfiguration(
            modeConfigured = true,
            deviceMode = resolveDraftDeviceMode(),
            kdsStation = resolveDraftKdsStation(),
            stationId = resolvedPosStation,
            storeNumber = draftStoreNumber,
            serverBase = draftServerBase,
            customOverrideUrl = rawOverride,
            kioskStationId = resolvedKioskStation
        )

        prefs.setKioskTemporarilyPaused(false)
        guardian.applyGuardianPolicy(this, forceStartLockTask = false)
        hideAllNativeOverlays()
        mainHandler.postDelayed({
            if (!isFinishing && !isDestroyed && !prefs.isKioskTemporarilyPaused()) {
                applyImmersiveFullscreen()
            }
        }, 300L)
        loadConfiguredUrl()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::modeSelectorCard.isInitialized) {
            val lp = modeSelectorCard.layoutParams
            lp.width = computeSelectorCardWidth()
            modeSelectorCard.layoutParams = lp
        }
        applyImmersiveFullscreen()
    }

    override fun onResume() {
        super.onResume()
        consecutiveInsetsRehideCount = 0
        guardian.acquireKeepAliveWakeLock()
        guardian.applyGuardianPolicy(this, forceStartLockTask = false)
        if (prefs.isKioskTemporarilyPaused()) {
            showSystemBars()
        } else {
            applyImmersiveFullscreen()
            mainHandler.postDelayed(reapplyImmersiveRunnable, 300L)
        }
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
        mainHandler.removeCallbacks(reapplyImmersiveRunnable)
        mainHandler.removeCallbacks(offlineAutoRetryRunnable)
        try {
            hideNavbarObserver?.let { contentResolver.unregisterContentObserver(it) }
            hideNavbarObserver = null
        } catch (_: Throwable) {
        }
        try {
            statusBarDispObserver?.let { contentResolver.unregisterContentObserver(it) }
            statusBarDispObserver = null
        } catch (_: Throwable) {
        }
        try {
            ViewCompat.setOnApplyWindowInsetsListener(window.decorView, null)
        } catch (_: Throwable) {
        }
        try {
            hardwareEventsReceiver?.let { unregisterReceiver(it) }
            hardwareEventsReceiver = null
        } catch (_: Throwable) {
        }
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            networkCallback?.let { cm?.unregisterNetworkCallback(it) }
            networkCallback = null
        } catch (_: Throwable) {
        }
        try {
            pinToneGenerator?.release()
            pinToneGenerator = null
        } catch (_: Throwable) {
        }
        guardian.releaseKeepAliveWakeLock()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            consecutiveInsetsRehideCount = 0
            if (prefs.isKioskTemporarilyPaused()) {
                showSystemBars()
            } else {
                applyImmersiveFullscreen()
            }
        }
    }

    private fun scheduleDebouncedImmersiveReapply() {
        if (isFinishing || isDestroyed || !::prefs.isInitialized || prefs.isKioskTemporarilyPaused()) return
        mainHandler.removeCallbacks(reapplyImmersiveRunnable)
        mainHandler.postDelayed(reapplyImmersiveRunnable, 150L)
    }

    private fun registerImmersiveGuards() {
        // 1) Observe Rockchip / YoungFeel OEM `Settings.System.hide_navbar` so any bottom-edge swipe-up
        //    that flips `hide_navbar` back to `0` is suppressed again within ~150ms.
        try {
            val uri = Settings.System.getUriFor(GuardianManager.OEM_SETTING_HIDE_NAVBAR)
            val observer = object : ContentObserver(mainHandler) {
                override fun onChange(selfChange: Boolean) {
                    if (!prefs.isKioskTemporarilyPaused() && guardian.readOemHideNavbarSetting() == 0) {
                        scheduleDebouncedImmersiveReapply()
                    }
                }
            }
            contentResolver.registerContentObserver(uri, false, observer)
            hideNavbarObserver = observer
        } catch (_: Throwable) {
        }

        // 1b) Observe YoungFeel OEM `Settings.System.statusbar_disp_f` (`0` = visible, `1` = hidden)
        //     so the 33px top StatusBar can never stay stuck over the Caja/KDS header bar.
        try {
            val sbUri = Settings.System.getUriFor(GuardianManager.OEM_SETTING_STATUSBAR_DISP)
            val sbObserver = object : ContentObserver(mainHandler) {
                override fun onChange(selfChange: Boolean) {
                    if (!prefs.isKioskTemporarilyPaused() && guardian.readOemStatusBarDispSetting() == 0) {
                        scheduleDebouncedImmersiveReapply()
                    }
                }
            }
            contentResolver.registerContentObserver(sbUri, false, sbObserver)
            statusBarDispObserver = sbObserver
        } catch (_: Throwable) {
        }

        // 2) Observe WindowInsets so transient or OEM navigation/status bars re-hide automatically
        //    whenever Kiosk is active and the soft keyboard (IME) is NOT open.
        try {
            ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { view, insets ->
                if (
                    ::prefs.isInitialized &&
                    !prefs.isKioskTemporarilyPaused() &&
                    !insets.isVisible(WindowInsetsCompat.Type.ime())
                ) {
                    val navVisible = insets.isVisible(WindowInsetsCompat.Type.navigationBars())
                    val statusVisible = insets.isVisible(WindowInsetsCompat.Type.statusBars())
                    if (navVisible || statusVisible) {
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastInsetsWindowStartMs > 5_000L) {
                            lastInsetsWindowStartMs = now
                            consecutiveInsetsRehideCount = 0
                        }
                        if (now - lastInsetsRehideMs >= 450L && consecutiveInsetsRehideCount < 4) {
                            lastInsetsRehideMs = now
                            consecutiveInsetsRehideCount += 1
                            scheduleDebouncedImmersiveReapply()
                        }
                    } else {
                        consecutiveInsetsRehideCount = 0
                    }
                }
                ViewCompat.onApplyWindowInsets(view, insets)
            }
        } catch (_: Throwable) {
        }
    }

    private fun dispatchWebEvent(eventName: String, detailJsonLiteral: String) {
        runOnUiThread {
            if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                try {
                    val js = "window.dispatchEvent(new CustomEvent('$eventName',{detail:$detailJsonLiteral}));"
                    webView.evaluateJavascript(js, null)
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun registerHardwareBroadcastReceiver() {
        try {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    val action = intent?.action ?: return
                    when (action) {
                        HardwareBridge.ACTION_USB_PERMISSION -> {
                            val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                            val device: UsbDevice? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                            } else {
                                @Suppress("DEPRECATION")
                                intent.getParcelableExtra(UsbManager.EXTRA_DEVICE)
                            }
                            dispatchWebEvent(
                                "gavilan-usb-permission",
                                "{granted:$granted,vendorId:${device?.vendorId ?: 0},productId:${device?.productId ?: 0}}"
                            )
                            runOnUiThread {
                                val msg = if (granted) {
                                    "Permiso USB concedido — impresora termica lista"
                                } else {
                                    "Permiso USB denegado por el usuario"
                                }
                                Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                            }
                        }
                        Intent.ACTION_POWER_CONNECTED -> {
                            dispatchWebEvent("gavilan-power-event", "{connected:true,timestamp:${System.currentTimeMillis()}}")
                        }
                        Intent.ACTION_POWER_DISCONNECTED -> {
                            dispatchWebEvent("gavilan-power-event", "{connected:false,timestamp:${System.currentTimeMillis()}}")
                        }
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(HardwareBridge.ACTION_USB_PERMISSION)
                addAction(Intent.ACTION_POWER_CONNECTED)
                addAction(Intent.ACTION_POWER_DISCONNECTED)
            }
            ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
            hardwareEventsReceiver = receiver
        } catch (_: Throwable) {
        }
    }

    private fun registerNetworkReconnectCallback() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    mainHandler.post {
                        if (
                            !isFinishing &&
                            !isDestroyed &&
                            ::offlineOverlay.isInitialized &&
                            offlineOverlay.visibility == View.VISIBLE &&
                            modeSelectorOverlay.visibility != View.VISIBLE &&
                            pinGateOverlay.visibility != View.VISIBLE &&
                            prefs.isModeConfigured()
                        ) {
                            mainHandler.removeCallbacks(offlineAutoRetryRunnable)
                            loadConfiguredUrl()
                        }
                    }
                }
            }
            cm.registerNetworkCallback(req, cb)
            networkCallback = cb
        } catch (_: Throwable) {
        }
    }

    fun getOfflineCacheStats(): OfflineWebCache.CacheStats {
        return if (::offlineWebCache.isInitialized) {
            offlineWebCache.getStats()
        } else {
            OfflineWebCache.CacheStats(0, 0L, 0L, OfflineWebCache.DEFAULT_MAX_CACHE_BYTES)
        }
    }

    fun isForceOfflineForTest(): Boolean = forceOfflineForTest

    fun clearWebViewCache(reloadAfter: Boolean) {
        try {
            if (::webView.isInitialized) {
                webView.clearCache(true)
            }
        } catch (_: Throwable) {
        }
        try {
            if (::offlineWebCache.isInitialized) {
                offlineWebCache.clearAll()
            }
        } catch (_: Throwable) {
        }
        if (reloadAfter && prefs.isModeConfigured()) {
            hideAllNativeOverlays()
            loadConfiguredUrl()
        }
    }

    @Suppress("DEPRECATION")
    private fun applyImmersiveFullscreen() {
        try {
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.isStatusBarContrastEnforced = false
                window.isNavigationBarContrastEnforced = false
            }
            WindowCompat.setDecorFitsSystemWindows(window, false)
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
                window.decorView.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                        View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_FULLSCREEN or
                        View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    )
            }
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.hide(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            if (::guardian.isInitialized && ::prefs.isInitialized && !prefs.isKioskTemporarilyPaused()) {
                guardian.suppressOemSystemBars()
            }
            window.decorView.requestApplyInsets()
        } catch (_: Throwable) {
        }
    }

    @Suppress("DEPRECATION")
    private fun showSystemBars() {
        try {
            mainHandler.removeCallbacks(reapplyImmersiveRunnable)
            window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.show(WindowInsetsCompat.Type.systemBars())
            if (::guardian.isInitialized) {
                guardian.restoreOemSystemBars()
            }
        } catch (_: Throwable) {
        }
    }

    fun enableKioskLock(forceStart: Boolean) {
        consecutiveInsetsRehideCount = 0
        prefs.setKioskTemporarilyPaused(false)
        applyImmersiveFullscreen()
        guardian.applyGuardianPolicy(this, forceStartLockTask = forceStart)
    }

    fun pauseKioskTemporarily() {
        guardian.pauseKioskTemporarily(this)
        showSystemBars()
    }

    /** Launches the stock Android Home launcher (excluding Gavilan POS) so developers exit cleanly to Android desktop. */
    private fun exitToAndroidLauncher() {
        try {
            hideSoftKeyboard()
            pinGateOverlay.visibility = View.GONE
            modeSelectorOverlay.visibility = View.GONE
        } catch (_: Throwable) {
        }

        // 1) Explicit target to stock Android Home launcher (e.g. com.android.launcher3/.uioverrides.QuickstepLauncher)
        try {
            val stockHome = guardian.findStockHomeLauncher()
            if (stockHome != null) {
                val launch = Intent(Intent.ACTION_MAIN).apply {
                    addCategory(Intent.CATEGORY_HOME)
                    component = stockHome
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
                }
                startActivity(launch)
                return
            }
        } catch (_: Throwable) {
        }

        // 2) Generic HOME intent (resolves to stock launcher after Device Owner switches persistent Home)
        try {
            val genericHome = Intent(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_HOME)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(genericHome)
            return
        } catch (_: Throwable) {
        }

        // 3) Last-resort fallback
        try {
            moveTaskToBack(true)
        } catch (_: Throwable) {
        }
    }

    fun disableKioskLock() {
        pauseKioskTemporarily()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_CAMERA_PERMISSION) {
            val pending = pendingWebPermissionRequest
            val resources = pendingWebPermissionResources
            pendingWebPermissionRequest = null
            pendingWebPermissionResources = null
            if (pending != null && resources != null) {
                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    pending.grant(resources)
                } else {
                    pending.deny()
                }
            }
        }
    }

    fun getCurrentWebViewUrl(): String = currentWebViewUrl

    private fun applyOrientationForCurrentMode() {
        val selectorOpen = ::modeSelectorOverlay.isInitialized && modeSelectorOverlay.visibility == View.VISIBLE
        val targetOrientation = if (!selectorOpen && prefs.getDeviceMode() == TerminalPrefs.MODE_KIOSK) {
            ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR
        } else {
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
        if (requestedOrientation != targetOrientation) {
            requestedOrientation = targetOrientation
        }
    }

    private fun buildBrandLogoBadge(sizeDp: Int): ImageView {
        return ImageView(this).apply {
            setImageResource(R.drawable.tacos_gavilan_logo)
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Tacos Gavilan"
            background = roundedBox("#FFFFFF", "#FEE2E2", 1, 12)
            setPadding(dp(3), dp(3), dp(3), dp(3))
            layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
        }
    }

    private fun resolveLoaderMessageForCurrentMode(): String {
        return when (prefs.getDeviceMode()) {
            TerminalPrefs.MODE_KDS -> when (prefs.getKdsStation()) {
                TerminalPrefs.STATION_DT_WINDOW -> "Cargando Drive-Thru Ventanilla (KDS 1)..."
                TerminalPrefs.STATION_DT_PREP -> "Cargando Drive-Thru Cocina (KDS 2)..."
                else -> "Cargando KDS Cocina..."
            }
            TerminalPrefs.MODE_CFD -> "Cargando Pantalla Cliente (CFD)..."
            TerminalPrefs.MODE_KIOSK -> "Cargando Kiosco Auto-Pedido..."
            else -> "Cargando Gavilan POS..."
        }
    }

    fun showNativeLoaderFromBridge(message: String?) {
        loaderPreviewActive = false
        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
        val clean = message?.trim().orEmpty()
        val displayMsg = if (
            clean.isEmpty() ||
            clean.equals("null", ignoreCase = true) ||
            clean.equals("undefined", ignoreCase = true)
        ) {
            resolveLoaderMessageForCurrentMode()
        } else {
            clean
        }
        surpriseLoaderView.show(
            message = displayMsg,
            subMessage = "Tacos Gavilan",
            phaseMode = SurpriseLoaderMath.PhaseMode.AUTO,
            enableSafetyTimeout = true,
            overlayMode = hasCompletedInitialPageLoad
        )
    }

    fun hideNativeLoaderFromBridge() {
        loaderPreviewActive = false
        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
        surpriseLoaderView.hide(fadeOut = true)
    }

    fun loadConfiguredUrl(isBackgroundRetry: Boolean = false) {
        loaderPreviewActive = false
        mainFrameHadError = false
        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
        mainHandler.removeCallbacks(offlineAutoRetryRunnable)
        applyOrientationForCurrentMode()
        offlineTitle.text = when (prefs.getDeviceMode()) {
            TerminalPrefs.MODE_KDS -> "Tacos Gavilan — Pantalla KDS (${prefs.getKdsStation()}) — Esperando servidor"
            TerminalPrefs.MODE_CFD -> "Tacos Gavilan — Pantalla Cliente CFD (${prefs.getStationId()}) — Esperando servidor"
            TerminalPrefs.MODE_KIOSK -> "Tacos Gavilan — Kiosco Auto-Pedido (${prefs.getKioskStationId()}) — Esperando servidor"
            else -> "Tacos Gavilan — Caja POS (${prefs.getStationId()}) — Esperando servidor"
        }
        if (!isBackgroundRetry) {
            offlineOverlay.visibility = View.GONE
            surpriseLoaderView.show(
                message = resolveLoaderMessageForCurrentMode(),
                subMessage = "Tacos Gavilan",
                phaseMode = SurpriseLoaderMath.PhaseMode.AUTO,
                enableSafetyTimeout = true,
                overlayMode = hasCompletedInitialPageLoad
            )
        }
        val targetUrl = prefs.getResolvedTargetUrl()
        currentWebViewUrl = targetUrl
        try {
            webView.stopLoading()
        } catch (_: Throwable) {
        }
        webView.loadUrl(targetUrl)
        webView.requestFocus()
    }

    fun hideAllNativeOverlays() {
        hideSoftKeyboard()
        pinGateOverlay.visibility = View.GONE
        modeSelectorOverlay.visibility = View.GONE
        applyOrientationForCurrentMode()
        applyImmersiveFullscreen()
        webView.requestFocus()
    }

    fun showServerSelectorDialog() {
        loaderPreviewActive = false
        mainHandler.removeCallbacks(hideLoaderSettledRunnable)
        if (::surpriseLoaderView.isInitialized) {
            surpriseLoaderView.hide(fadeOut = false)
        }
        isPopulatingSelector = true

        val currentMode = prefs.getDeviceMode()
        val currentKdsStation = prefs.getKdsStation()
        draftRoleChoice = when {
            currentMode == TerminalPrefs.MODE_CFD -> RoleChoice.CFD
            currentMode == TerminalPrefs.MODE_KIOSK -> RoleChoice.KIOSK
            currentMode == TerminalPrefs.MODE_POS -> RoleChoice.POS
            currentKdsStation == TerminalPrefs.STATION_DT_WINDOW -> RoleChoice.DT_WINDOW
            currentKdsStation == TerminalPrefs.STATION_DT_PREP -> RoleChoice.DT_PREP
            else -> RoleChoice.KDS_KITCHEN
        }
        draftKdsKitchenStation = if (TerminalPrefs.isDriveThruKdsStation(currentKdsStation)) {
            TerminalPrefs.DEFAULT_KDS_STATION
        } else {
            currentKdsStation
        }
        draftPosStation = prefs.getStationId()
        draftKioskStation = prefs.getKioskStationId()
        draftStoreNumber = prefs.getStoreNumber()
        draftServerBase = prefs.getServerBase()

        posStationInput.setText(draftPosStation)
        kioskStationInput.setText(draftKioskStation)
        customOverrideInput.setText(prefs.getCustomOverrideUrl())
        allowAdbCheckBox.isChecked = prefs.isAllowAdbDebugging()

        val storeIdx = TerminalPrefs.STORE_OPTIONS
            .indexOfFirst { it.number == draftStoreNumber }
            .let { if (it >= 0) it else TerminalPrefs.STORE_OPTIONS.indexOfFirst { s -> s.number == TerminalPrefs.DEFAULT_STORE_NUMBER } }
        if (storeIdx >= 0) {
            storeSpinner.setSelection(storeIdx, false)
        }

        cancelSetupBtn.visibility = if (prefs.isModeConfigured()) View.VISIBLE else View.GONE

        isPopulatingSelector = false
        refreshGuardianTelemetry()
        refreshModeSelectorUi()

        val lp = modeSelectorCard.layoutParams
        lp.width = computeSelectorCardWidth()
        modeSelectorCard.layoutParams = lp

        pinGateOverlay.visibility = View.GONE
        offlineOverlay.visibility = View.GONE
        modeSelectorOverlay.visibility = View.VISIBLE
        applyOrientationForCurrentMode()
        modeSelectorOverlay.scrollTo(0, 0)
        hideSoftKeyboard()
    }
}
