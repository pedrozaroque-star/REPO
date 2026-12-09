package com.tacosgavilan.pos

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.ActivityOptions
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.os.UserManager
import android.provider.Settings
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Gavilan Guardian — Native Android 14 Device Owner MDM, Kiosk Lock, Watchdog,
 * Hardware Telemetry, and Silent SHA-256 Verified OTA APK Installer.
 *
 * CRITICAL SAFETY GUARDRAIL:
 * `allowAdbDebugging` defaults to `true` so Wireless ADB is NEVER blocked unless an administrator
 * explicitly enables Production Strict Mode inside Guardian Settings.
 */
class GuardianManager(
    private val context: Context,
    private val prefs: TerminalPrefs
) {
    companion object {
        const val ACTION_INSTALL_COMMITTED = "com.tacosgavilan.pos.OTA_INSTALL_COMMITTED"
        const val OEM_SETTING_HIDE_NAVBAR = "hide_navbar"
        const val OEM_SETTING_STATUSBAR_DISP = "statusbar_disp_f"
        val OEM_HIDE_NAV_ACTIONS = listOf(
            "com.youngfeel.hide_nav_bar",
            "com.allwinner.hide_nav_bar"
        )
        val OEM_SHOW_NAV_ACTIONS = listOf(
            "com.youngfeel.show_nav_bar",
            "com.allwinner.show_nav_bar"
        )
        const val YOUNGFEEL_HIDE_TOPBAR_ACTION = "com.youngfeel.show_status_bar"
        const val YOUNGFEEL_SHOW_TOPBAR_ACTION = "com.youngfeel.hide_status_bar"
        const val ALLWINNER_HIDE_TOPBAR_ACTION = "com.allwinner.hide_status_bar"
        const val ALLWINNER_SHOW_TOPBAR_ACTION = "com.allwinner.show_status_bar"
        private const val MAX_OTA_APK_BYTES = 100L * 1024L * 1024L // 100 MB safety cap
        private const val WATCHDOG_RESTART_DELAY_MS = 1500L
        @Volatile
        private var watchdogInstalled = false
    }

    private val appContext = context.applicationContext
    private var wakeLock: PowerManager.WakeLock? = null

    @Volatile
    private var statusBarDisabledState: Boolean = false

    fun isDeviceOwner(): Boolean {
        return try {
            val dpm = appContext.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
            dpm?.isDeviceOwnerApp(appContext.packageName) == true
        } catch (_: Throwable) {
            false
        }
    }

    fun isLockTaskActive(): Boolean {
        return try {
            val am = appContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            am?.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE
        } catch (_: Throwable) {
            false
        }
    }

    fun isStatusBarDisabled(): Boolean = statusBarDisabledState

    /**
     * Reads YoungFeel/Rockchip OEM `Settings.System.statusbar_disp_f`:
     * On YF_031B Android 14 firmware, `1` = top StatusBar hidden (`persist.sys.yfHideTopBar=1`),
     * `0` = top StatusBar forced visible (`add TopBar`), `-1` = non-YoungFeel device.
     */
    fun readOemStatusBarDispSetting(): Int {
        return try {
            Settings.System.getInt(appContext.contentResolver, OEM_SETTING_STATUSBAR_DISP, -1)
        } catch (_: Throwable) {
            -1
        }
    }

    /**
     * YoungFeel Android 14 (`YF_031B` / RK3576S) ROM has inverted status-bar broadcast names in
     * `CentralSurfaces`: `com.youngfeel.show_status_bar` sets `yfHideTopBar=1` (HIDES top bar),
     * whereas `com.youngfeel.hide_status_bar` / `com.allwinner.hide_status_bar` sets `yfHideTopBar=0`
     * and calls `add TopBar` (re-adding the 33px semi-transparent dark overlay that blocks header taps).
     */
    fun isYoungFeelInvertedStatusBarRom(): Boolean {
        return Build.MODEL.startsWith("YF_", ignoreCase = true) || readOemStatusBarDispSetting() != -1
    }

    /**
     * Sends verified zero-permission Rockchip / YoungFeel / Allwinner OEM system broadcasts to
     * suppress the custom persistent bottom navigation bar (`NavigationBar0 1920x66`) and top status bar.
     * Safe no-op on stock AOSP / Samsung tablets that do not register these broadcasts.
     */
    fun suppressOemSystemBars() {
        for (action in OEM_HIDE_NAV_ACTIONS) {
            try {
                appContext.sendBroadcast(Intent(action))
            } catch (_: Throwable) {
            }
        }
        val topBarHideAction = if (isYoungFeelInvertedStatusBarRom()) {
            YOUNGFEEL_HIDE_TOPBAR_ACTION
        } else {
            ALLWINNER_HIDE_TOPBAR_ACTION
        }
        try {
            appContext.sendBroadcast(Intent(topBarHideAction))
        } catch (_: Throwable) {
        }
    }

    /**
     * Restores the Rockchip / YoungFeel / Allwinner OEM bottom navigation bar and top status bar when
     * Kiosk mode is temporarily paused via the 5-tap Manager PIN gate.
     */
    fun restoreOemSystemBars() {
        for (action in OEM_SHOW_NAV_ACTIONS) {
            try {
                appContext.sendBroadcast(Intent(action))
            } catch (_: Throwable) {
            }
        }
        val topBarShowAction = if (isYoungFeelInvertedStatusBarRom()) {
            YOUNGFEEL_SHOW_TOPBAR_ACTION
        } else {
            ALLWINNER_SHOW_TOPBAR_ACTION
        }
        try {
            appContext.sendBroadcast(Intent(topBarShowAction))
        } catch (_: Throwable) {
        }
    }

    /**
     * Reads YoungFeel/Rockchip OEM `Settings.System.hide_navbar`:
     * `1` = hidden, `0` = visible, `-1` = setting not present (non-YoungFeel device).
     */
    fun readOemHideNavbarSetting(): Int {
        return try {
            Settings.System.getInt(appContext.contentResolver, OEM_SETTING_HIDE_NAVBAR, -1)
        } catch (_: Throwable) {
            -1
        }
    }

    /**
     * Resolves the stock Android Home launcher (e.g. `com.android.launcher3/.uioverrides.QuickstepLauncher`),
     * excluding Tacos Gavilan POS itself and Android Settings' `FallbackHome`.
     * Requires `<queries>` in `AndroidManifest.xml` on Android 11–14 (API 30+).
     */
    fun findStockHomeLauncher(): ComponentName? {
        try {
            val homeIntent = Intent(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_HOME)
            }
            val pm = appContext.packageManager
            val candidates = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(
                    homeIntent,
                    PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_ALL.toLong())
                )
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(homeIntent, PackageManager.MATCH_ALL)
            }
            val stock = candidates.firstOrNull { info ->
                val pkg = info.activityInfo?.packageName
                val cls = info.activityInfo?.name
                !pkg.isNullOrBlank() &&
                    !cls.isNullOrBlank() &&
                    pkg != appContext.packageName &&
                    !pkg.contains("settings", ignoreCase = true) &&
                    !cls.contains("FallbackHome", ignoreCase = true)
            } ?: candidates.firstOrNull { info ->
                val pkg = info.activityInfo?.packageName
                !pkg.isNullOrBlank() && pkg != appContext.packageName
            }
            if (stock?.activityInfo != null) {
                return ComponentName(stock.activityInfo.packageName, stock.activityInfo.name)
            }
        } catch (_: Throwable) {
        }

        val knownLaunchers = listOf(
            ComponentName("com.android.launcher3", "com.android.launcher3.uioverrides.QuickstepLauncher"),
            ComponentName("com.android.launcher3", "com.android.launcher3.Launcher"),
            ComponentName("com.google.android.apps.nexuslauncher", "com.google.android.apps.nexuslauncher.NexusLauncherActivity")
        )
        for (candidate in knownLaunchers) {
            try {
                val probe = Intent(Intent.ACTION_MAIN).apply {
                    addCategory(Intent.CATEGORY_HOME)
                    component = candidate
                }
                val resolved = appContext.packageManager.resolveActivity(probe, 0)
                if (resolved?.activityInfo != null) {
                    return ComponentName(resolved.activityInfo.packageName, resolved.activityInfo.name)
                }
            } catch (_: Throwable) {
            }
        }
        return null
    }

    private fun buildHomeIntentFilter(): IntentFilter = IntentFilter(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_HOME)
        addCategory(Intent.CATEGORY_DEFAULT)
    }

    fun applyGuardianPolicy(activity: Activity, forceStartLockTask: Boolean = false) {
        try {
            val dpm = appContext.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
            if (dpm != null && dpm.isDeviceOwnerApp(appContext.packageName)) {
                val admin = GavilanDeviceAdminReceiver.componentName(appContext)

                // Whitelist our package for silent Lock Task without user confirmation dialog
                dpm.setLockTaskPackages(admin, arrayOf(appContext.packageName))

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    dpm.setLockTaskFeatures(admin, DevicePolicyManager.LOCK_TASK_FEATURE_NONE)
                }

                // Prevent lockscreen interruptions on batteryless 12V DC kiosks
                try {
                    dpm.setKeyguardDisabled(admin, true)
                } catch (_: Throwable) {
                }

                // Keep screen awake on AC/USB/Wireless power (7 = AC|USB|WIRELESS)
                try {
                    dpm.setGlobalSetting(admin, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, "7")
                } catch (_: Throwable) {
                }

                // Require automatic network time sync so POS/KDS timestamps & business-day boundaries stay exact
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        dpm.setAutoTimeEnabled(admin, true)
                    } else {
                        @Suppress("DEPRECATION")
                        dpm.setAutoTimeRequired(admin, true)
                    }
                } catch (_: Throwable) {
                }

                // Protect Tacos Gavilan POS/KDS app against accidental uninstall
                try {
                    dpm.setUninstallBlocked(admin, appContext.packageName, true)
                } catch (_: Throwable) {
                }

                // Safe kiosk user restrictions (does NOT block ADB updates or Device Owner OTA)
                val safeRestrictions = listOf(
                    UserManager.DISALLOW_SAFE_BOOT,
                    UserManager.DISALLOW_FACTORY_RESET,
                    UserManager.DISALLOW_ADD_USER,
                    UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES
                )
                for (restriction in safeRestrictions) {
                    try {
                        dpm.addUserRestriction(admin, restriction)
                    } catch (_: Throwable) {
                    }
                }

                // Allow IT/ADB maintenance uninstall of OTHER third-party apps when ADB debugging is enabled
                // or Kiosk is paused; com.tacosgavilan.pos itself stays permanently locked via setUninstallBlocked(true).
                try {
                    if (prefs.isAllowAdbDebugging() || prefs.isKioskTemporarilyPaused()) {
                        dpm.clearUserRestriction(admin, UserManager.DISALLOW_UNINSTALL_APPS)
                    } else {
                        dpm.addUserRestriction(admin, UserManager.DISALLOW_UNINSTALL_APPS)
                    }
                } catch (_: Throwable) {
                }

                // CRITICAL SAFETY GUARDRAIL: Keep Wireless ADB enabled by default!
                try {
                    if (prefs.isAllowAdbDebugging()) {
                        dpm.clearUserRestriction(admin, UserManager.DISALLOW_DEBUGGING_FEATURES)
                    } else {
                        dpm.addUserRestriction(admin, UserManager.DISALLOW_DEBUGGING_FEATURES)
                    }
                } catch (_: Throwable) {
                }

                // Volume stays adjustable by default so kitchen KDS alerts remain audible
                try {
                    if (prefs.isDisallowVolumeAdjust()) {
                        dpm.addUserRestriction(admin, UserManager.DISALLOW_ADJUST_VOLUME)
                    } else {
                        dpm.clearUserRestriction(admin, UserManager.DISALLOW_ADJUST_VOLUME)
                    }
                } catch (_: Throwable) {
                }

                if (!prefs.isKioskTemporarilyPaused()) {
                    // Register as persistent default HOME launcher for automatic 12V DC power-loss recovery
                    try {
                        val stockHome = findStockHomeLauncher()
                        if (stockHome != null) {
                            dpm.clearPackagePersistentPreferredActivities(admin, stockHome.packageName)
                        }
                        dpm.addPersistentPreferredActivity(
                            admin,
                            buildHomeIntentFilter(),
                            ComponentName(appContext, MainActivity::class.java)
                        )
                    } catch (_: Throwable) {
                    }
                    // Suppress Android status bar & heads-up notifications (e.g. "Wireless debugging connected")
                    try {
                        val disabled = dpm.setStatusBarDisabled(admin, true)
                        statusBarDisabledState = disabled
                    } catch (_: Throwable) {
                    }
                    suppressOemSystemBars()
                    if (!isLockTaskActive()) {
                        try {
                            activity.startLockTask()
                        } catch (_: Throwable) {
                        }
                    }
                } else {
                    try {
                        dpm.clearPackagePersistentPreferredActivities(admin, appContext.packageName)
                        val stockHome = findStockHomeLauncher()
                        if (stockHome != null) {
                            dpm.addPersistentPreferredActivity(admin, buildHomeIntentFilter(), stockHome)
                        }
                    } catch (_: Throwable) {
                    }
                    try {
                        dpm.setStatusBarDisabled(admin, false)
                        statusBarDisabledState = false
                    } catch (_: Throwable) {
                    }
                    restoreOemSystemBars()
                }
            } else if (forceStartLockTask) {
                try {
                    activity.startLockTask()
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
            // Safe no-op when Device Owner is not provisioned
        }
    }

    fun pauseKioskTemporarily(activity: Activity) {
        prefs.setKioskTemporarilyPaused(true)
        try {
            activity.stopLockTask()
        } catch (_: Throwable) {
        }
        try {
            val dpm = appContext.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
            if (dpm != null && dpm.isDeviceOwnerApp(appContext.packageName)) {
                val admin = GavilanDeviceAdminReceiver.componentName(appContext)
                try {
                    dpm.clearPackagePersistentPreferredActivities(admin, appContext.packageName)
                    val stockHome = findStockHomeLauncher()
                    if (stockHome != null) {
                        dpm.addPersistentPreferredActivity(admin, buildHomeIntentFilter(), stockHome)
                    }
                } catch (_: Throwable) {
                }
                dpm.setStatusBarDisabled(admin, false)
                statusBarDisabledState = false
                try {
                    dpm.clearUserRestriction(admin, UserManager.DISALLOW_UNINSTALL_APPS)
                } catch (_: Throwable) {
                }
                if (prefs.isAllowAdbDebugging()) {
                    dpm.clearUserRestriction(admin, UserManager.DISALLOW_DEBUGGING_FEATURES)
                }
            }
        } catch (_: Throwable) {
        }
        restoreOemSystemBars()
    }

    fun resumeKioskLock(activity: Activity) {
        prefs.setKioskTemporarilyPaused(false)
        applyGuardianPolicy(activity, forceStartLockTask = true)
    }

    fun acquireKeepAliveWakeLock() {
        try {
            if (wakeLock?.isHeld == true) return
            val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tacosgavilan:guardian_keepalive")
            wl.setReferenceCounted(false)
            wl.acquire()
            wakeLock = wl
        } catch (_: Throwable) {
        }
    }

    fun releaseKeepAliveWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
            wakeLock = null
        } catch (_: Throwable) {
        }
    }

    fun tryAutoGrantCameraPermission(): Boolean {
        return try {
            val dpm = appContext.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
                ?: return false
            if (!dpm.isDeviceOwnerApp(appContext.packageName)) return false
            val admin = GavilanDeviceAdminReceiver.componentName(appContext)
            dpm.setPermissionGrantState(
                admin,
                appContext.packageName,
                Manifest.permission.CAMERA,
                DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED
            )
        } catch (_: Throwable) {
            false
        }
    }

    fun tryAutoGrantBluetoothPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        return try {
            val dpm = appContext.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
                ?: return false
            if (!dpm.isDeviceOwnerApp(appContext.packageName)) return false
            val admin = GavilanDeviceAdminReceiver.componentName(appContext)
            dpm.setPermissionGrantState(
                admin,
                appContext.packageName,
                Manifest.permission.BLUETOOTH_CONNECT,
                DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED
            )
        } catch (_: Throwable) {
            false
        }
    }

    fun installCrashWatchdog() {
        if (watchdogInstalled) return
        watchdogInstalled = true
        val previousHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            try {
                val restartIntent = Intent(appContext, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                }
                val piFlags = PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
                val optionsBundle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ActivityOptions.makeBasic()
                        .setPendingIntentBackgroundActivityStartMode(
                            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
                        )
                        .toBundle()
                } else {
                    null
                }
                val pi = PendingIntent.getActivity(appContext, 9914, restartIntent, piFlags, optionsBundle)
                val am = appContext.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                am?.set(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + WATCHDOG_RESTART_DELAY_MS, pi)
            } catch (_: Throwable) {
            }
            previousHandler?.uncaughtException(thread, throwable)
        }
    }

    fun detectNetworkType(): String {
        return try {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return "NONE"
            val active = cm.activeNetwork ?: return "NONE"
            val caps = cm.getNetworkCapabilities(active) ?: return "NONE"
            when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ETHERNET"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "WIFI"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "CELLULAR"
                else -> "NONE"
            }
        } catch (_: Throwable) {
            "NONE"
        }
    }

    data class PowerThermalTelemetry(
        val batteryPercent: Int,
        val batteryPresent: Boolean,
        val isCharging: Boolean,
        val chargingState: String,
        val thermalStatus: String,
        val thermalStatusCode: Int,
        val temperatureC: Double
    )

    fun readPowerAndThermalTelemetry(): PowerThermalTelemetry {
        var batteryPercent = -1
        var batteryPresent = false
        var isCharging = false
        var chargingState = "NO_BATTERY_DC"
        var temperatureC = -1.0

        try {
            val intent = appContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (intent != null) {
                val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                batteryPresent = intent.getBooleanExtra(BatteryManager.EXTRA_PRESENT, false)
                val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN)
                val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
                val tempTenths = intent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)

                if (level >= 0 && scale > 0) {
                    batteryPercent = ((level * 100) / scale).coerceIn(0, 100)
                }
                if (tempTenths > -500 && tempTenths < 2000) {
                    temperatureC = tempTenths / 10.0
                }
                isCharging =
                    status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL ||
                    plugged != 0

                chargingState = when {
                    !batteryPresent && plugged != 0 -> "AC_POWERED"
                    !batteryPresent -> "NO_BATTERY_DC"
                    status == BatteryManager.BATTERY_STATUS_CHARGING -> "CHARGING"
                    status == BatteryManager.BATTERY_STATUS_FULL -> "FULL"
                    plugged != 0 -> "AC_POWERED"
                    status == BatteryManager.BATTERY_STATUS_DISCHARGING -> "DISCHARGING"
                    status == BatteryManager.BATTERY_STATUS_NOT_CHARGING -> "NOT_CHARGING"
                    else -> "UNKNOWN"
                }
            }
        } catch (_: Throwable) {
        }

        var thermalStatusCode = -1
        var thermalStatus = "UNAVAILABLE"
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
                if (pm != null) {
                    thermalStatusCode = pm.currentThermalStatus
                    thermalStatus = when (thermalStatusCode) {
                        PowerManager.THERMAL_STATUS_NONE -> "NORMAL"
                        PowerManager.THERMAL_STATUS_LIGHT -> "LIGHT"
                        PowerManager.THERMAL_STATUS_MODERATE -> "MODERATE"
                        PowerManager.THERMAL_STATUS_SEVERE -> "SEVERE"
                        PowerManager.THERMAL_STATUS_CRITICAL -> "CRITICAL"
                        PowerManager.THERMAL_STATUS_EMERGENCY -> "EMERGENCY"
                        PowerManager.THERMAL_STATUS_SHUTDOWN -> "SHUTDOWN"
                        else -> "UNKNOWN"
                    }
                }
            }
        } catch (_: Throwable) {
        }

        if (temperatureC < 0.0) {
            try {
                val thermalFile = File("/sys/class/thermal/thermal_zone0/temp")
                if (thermalFile.canRead()) {
                    val raw = thermalFile.readText().trim().toDoubleOrNull()
                    if (raw != null && raw > 0.0) {
                        temperatureC = if (raw > 1000.0) raw / 1000.0 else raw
                    }
                }
            } catch (_: Throwable) {
            }
        }

        return PowerThermalTelemetry(
            batteryPercent = batteryPercent,
            batteryPresent = batteryPresent,
            isCharging = isCharging,
            chargingState = chargingState,
            thermalStatus = thermalStatus,
            thermalStatusCode = thermalStatusCode,
            temperatureC = temperatureC
        )
    }

    fun buildGuardianStatusJson(
        localIpv4: String,
        usbDevicesCount: Int,
        usbPrinterCount: Int
    ): JSONObject {
        val am = appContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val memInfo = ActivityManager.MemoryInfo()
        if (am != null) {
            am.getMemoryInfo(memInfo)
        }
        val freeRamMb = memInfo.availMem / (1024L * 1024L)
        val totalRamMb = memInfo.totalMem / (1024L * 1024L)
        val usedRamPct = if (totalRamMb > 0L) {
            (((totalRamMb - freeRamMb) * 100L) / totalRamMb).toInt().coerceIn(0, 100)
        } else {
            0
        }
        val uptimeMinutes = SystemClock.elapsedRealtime() / 60_000L
        val powerThermal = readPowerAndThermalTelemetry()

        return JSONObject().apply {
            put("appVersion", BuildConfig.VERSION_NAME)
            put("versionCode", BuildConfig.VERSION_CODE)
            put("deviceModel", Build.MODEL ?: "Android")
            put("manufacturer", Build.MANUFACTURER ?: "")
            put("androidRelease", Build.VERSION.RELEASE ?: "14")
            put("sdkInt", Build.VERSION.SDK_INT)
            put("isDeviceOwner", isDeviceOwner())
            put("isLockTaskActive", isLockTaskActive())
            put("statusBarDisabled", isStatusBarDisabled())
            put("oemHideNavbarSetting", readOemHideNavbarSetting())
            put("allowAdbDebugging", prefs.isAllowAdbDebugging())
            put("disallowVolumeAdjust", prefs.isDisallowVolumeAdjust())
            put("kioskTemporarilyPaused", prefs.isKioskTemporarilyPaused())
            put("hasCustomManagerPin", prefs.hasCustomManagerPin())
            put("networkType", detectNetworkType())
            put("ipAddress", localIpv4)
            put("uptimeMinutes", uptimeMinutes)
            put("freeRamMb", freeRamMb)
            put("memoryFreeMb", freeRamMb)
            put("totalRamMb", totalRamMb)
            put("usedRamPct", usedRamPct)
            put("batteryPercent", powerThermal.batteryPercent)
            put("batteryPresent", powerThermal.batteryPresent)
            put("isCharging", powerThermal.isCharging)
            put("chargingState", powerThermal.chargingState)
            put("thermalStatus", powerThermal.thermalStatus)
            put("thermalStatusCode", powerThermal.thermalStatusCode)
            put("temperatureC", powerThermal.temperatureC)
            put("usbDevicesCount", usbDevicesCount)
            put("usbPrinterCount", usbPrinterCount)
            put("deviceMode", prefs.getDeviceMode())
            put("kdsStation", prefs.getKdsStation())
            put("stationId", prefs.getStationId())
            put("kioskStationId", prefs.getKioskStationId())
            put("storeNumber", prefs.getStoreNumber())
            put("serverBase", prefs.getServerBase())
            put("currentUrl", prefs.getResolvedTargetUrl())
            put("lastOtaStatus", prefs.getLastOtaStatus())
        }
    }

    /**
     * Downloads an APK, verifies its SHA-256 checksum strictly, and triggers a silent zero-touch
     * PackageInstaller install session when running as Device Owner.
     */
    fun installOtaApk(apkUrl: String?, expectedSha256: String?): JSONObject {
        val cleanUrl = apkUrl?.trim().orEmpty()
        val cleanExpectedHash = expectedSha256?.trim()?.lowercase().orEmpty()

        if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
            return JSONObject()
                .put("ok", false)
                .put("status", "INVALID_URL")
                .put("message", "URL OTA invalida: debe iniciar con http:// o https://")
        }

        if (!OriginSecurityPolicy.isAllowedOtaUrl(cleanUrl)) {
            return JSONObject()
                .put("ok", false)
                .put("status", "INSECURE_OTA_URL")
                .put("message", "OTA bloqueado: URLs fuera de red LAN RFC1918 requieren HTTPS obligatorio.")
        }

        if (!isDeviceOwner()) {
            return JSONObject()
                .put("ok", false)
                .put("status", "NOT_DEVICE_OWNER")
                .put("message", "OTA silencioso requiere Gavilan Guardian en modo Device Owner.")
        }

        if (!Regex("^[0-9a-f]{64}$").matches(cleanExpectedHash)) {
            return JSONObject()
                .put("ok", false)
                .put("status", "INVALID_SHA256")
                .put("message", "Se requiere expectedSha256 valido de 64 caracteres hexadecimales.")
        }

        val tempFile = File(appContext.cacheDir, "gavilan_ota_pending.apk")
        var connection: HttpURLConnection? = null

        return try {
            if (tempFile.exists()) tempFile.delete()

            connection = (URL(cleanUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 15_000
                readTimeout = 60_000
                instanceFollowRedirects = true
            }

            val responseCode = connection.responseCode
            val finalUrl = connection.url?.toString().orEmpty()
            if (finalUrl.isNotEmpty() && !OriginSecurityPolicy.isAllowedOtaUrl(finalUrl)) {
                return JSONObject()
                    .put("ok", false)
                    .put("status", "INSECURE_OTA_REDIRECT")
                    .put("message", "OTA bloqueado: redireccion hacia URL insegura no permitida.")
            }
            if (responseCode !in 200..299) {
                return JSONObject()
                    .put("ok", false)
                    .put("status", "HTTP_ERROR")
                    .put("httpStatus", responseCode)
                    .put("message", "Error descargando APK OTA (HTTP $responseCode).")
            }

            val digest = MessageDigest.getInstance("SHA-256")
            var totalBytes = 0L
            connection.inputStream.use { input ->
                FileOutputStream(tempFile).use { output ->
                    val buffer = ByteArray(16 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        totalBytes += read
                        if (totalBytes > MAX_OTA_APK_BYTES) {
                            throw IllegalStateException("APK OTA excede el limite maximo de 100 MB.")
                        }
                        digest.update(buffer, 0, read)
                        output.write(buffer, 0, read)
                    }
                    output.flush()
                }
            }

            val actualHash = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actualHash.equals(cleanExpectedHash, ignoreCase = true)) {
                tempFile.delete()
                return JSONObject()
                    .put("ok", false)
                    .put("status", "SHA256_MISMATCH")
                    .put("expectedSha256", cleanExpectedHash)
                    .put("actualSha256", actualHash)
                    .put("message", "Verificacion SHA-256 fallida. Instalacion OTA abortada por seguridad.")
            }

            val installer = appContext.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(appContext.packageName)
            }
            val sessionId = installer.createSession(params)
            val activeSession = installer.openSession(sessionId)

            try {
                activeSession.openWrite("gavilan_ota_base.apk", 0, totalBytes).use { outStream ->
                    FileInputStream(tempFile).use { inStream ->
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            val n = inStream.read(buf)
                            if (n <= 0) break
                            outStream.write(buf, 0, n)
                        }
                    }
                    activeSession.fsync(outStream)
                }

                // Explicit component intent required for mutable PendingIntent on Android 14 (API 34)
                val callbackIntent = Intent(appContext, OtaInstallReceiver::class.java).apply {
                    action = ACTION_INSTALL_COMMITTED
                }
                val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                } else {
                    PendingIntent.FLAG_UPDATE_CURRENT
                }
                val statusIntent = PendingIntent.getBroadcast(appContext, sessionId, callbackIntent, piFlags)

                val committedStatus = JSONObject().apply {
                    put("ok", true)
                    put("status", "COMMITTED")
                    put("sessionId", sessionId)
                    put("sha256", actualHash)
                    put("bytes", totalBytes)
                    put("timestampMs", System.currentTimeMillis())
                    put("message", "APK OTA verificada por SHA-256 y enviada a PackageInstaller.")
                }
                prefs.setLastOtaStatus(committedStatus.toString())

                activeSession.commit(statusIntent.intentSender)
                activeSession.close()
                tempFile.delete()

                committedStatus
            } catch (inner: Throwable) {
                try {
                    activeSession.abandon()
                } catch (_: Throwable) {
                }
                throw inner
            }
        } catch (e: Throwable) {
            try {
                if (tempFile.exists()) tempFile.delete()
            } catch (_: Throwable) {
            }
            val errJson = JSONObject().apply {
                put("ok", false)
                put("status", "OTA_ERROR")
                put("timestampMs", System.currentTimeMillis())
                put("message", "Fallo instalacion OTA: ${e.message ?: "Error desconocido"}")
            }
            prefs.setLastOtaStatus(errJson.toString())
            errJson
        } finally {
            try {
                connection?.disconnect()
            } catch (_: Throwable) {
            }
        }
    }
}
