package com.tacosgavilan.pos

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors

/**
 * Native Android 14 hardware & Gavilan Guardian bridge exposed to WebView as `window.GavilanHardware`.
 * Enables direct RFC1918 TCP :9100 printing (Toast TP200 / Epson TM-L90 + RJ12 cash drawer),
 * direct USB Host ESC/POS printing, LAN :9100 printer discovery, POS/KDS/Drive-Thru 2-KDS mode
 * switching, Device Owner Lock Task control, Guardian telemetry, and SHA-256 verified OTA installs.
 */
class HardwareBridge(
    private val activity: MainActivity,
    private val prefs: TerminalPrefs,
    private val guardian: GuardianManager,
    private val pinGuard: PinAttemptGuard = PinAttemptGuard()
) {
    companion object {
        const val ACTION_USB_PERMISSION = "com.tacosgavilan.pos.USB_PERMISSION"
        private val ALLOWED_PORTS = setOf(9100, 9101, 9102)
        private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
        private val KNOWN_THERMAL_PRINTER_VIDS = setOf(1208, 1305, 5380, 7531, 1155)
        private val DRAWER_DUAL_KICK_BYTES = byteArrayOf(
            0x1B, 0x40,                                    // ESC @ (init)
            0x1B, 0x70, 0x00, 0x19, 0xFA.toByte(),         // ESC p 0 (RJ12 Pin 2)
            0x1B, 0x70, 0x01, 0x19, 0xFA.toByte()          // ESC p 1 (RJ12 Pin 5)
        )
        private val BLUETOOTH_MAC_REGEX = Regex("^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$")

        fun isValidBluetoothMac(mac: String?): Boolean {
            if (mac.isNullOrBlank()) return false
            return BLUETOOTH_MAC_REGEX.matches(mac.trim())
        }
        private val TOAST_FACTORY_IPS = listOf(
            "192.168.192.168",
            "192.168.192.169",
            "192.168.192.170",
            "192.168.192.171",
            "192.168.192.172",
            "192.168.192.173",
            "192.168.192.174",
            "192.168.192.175"
        )

        fun isPrivateRfc1918Ipv4(host: String): Boolean {
            val parts = host.trim().split(".")
            if (parts.size != 4) return false
            val nums = parts.map { it.toIntOrNull() ?: return false }
            if (nums.any { it < 0 || it > 255 }) return false
            val (a, b) = nums
            return a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31)
        }

        /**
         * Validates a 3-octet IPv4 subnet prefix (e.g. `192.168.0`, `10.0.1`, `172.16.5`)
         * strictly against RFC1918 private LAN ranges to prevent SSRF / public network scanning.
         */
        fun isPrivateRfc1918SubnetPrefix(prefix: String): Boolean {
            val clean = prefix.trim()
            val parts = clean.split(".")
            if (parts.size != 3) return false
            val nums = parts.map { it.toIntOrNull() ?: return false }
            if (nums.any { it < 0 || it > 255 }) return false
            val (a, b) = nums
            return a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31)
        }
    }

    internal fun detectLocalIpv4(): String {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return ""
            var wifiFallback = ""
            while (interfaces.hasMoreElements()) {
                val iface = interfaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (!isPrivateRfc1918Ipv4(ip)) continue
                        if (iface.name.startsWith("eth")) return ip
                        if (wifiFallback.isEmpty()) wifiFallback = ip
                    }
                }
            }
            return wifiFallback
        } catch (_: Throwable) {
            return ""
        }
    }

    internal fun countAllUsbDevices(): Int {
        return try {
            val usbManager = activity.getSystemService(Context.USB_SERVICE) as? UsbManager ?: return 0
            usbManager.deviceList.size
        } catch (_: Throwable) {
            0
        }
    }

    private fun hasBulkOutEndpoint(dev: UsbDevice): Boolean {
        for (i in 0 until dev.interfaceCount) {
            val iface = dev.getInterface(i)
            for (e in 0 until iface.endpointCount) {
                val ep = iface.getEndpoint(e)
                if (ep.direction == UsbConstants.USB_DIR_OUT && ep.type == UsbConstants.USB_ENDPOINT_XFER_BULK) {
                    return true
                }
            }
        }
        return false
    }

    internal fun findUsbPrinters(): List<UsbDevice> {
        val usbManager = activity.getSystemService(Context.USB_SERVICE) as? UsbManager ?: return emptyList()
        return usbManager.deviceList.values.filter { dev ->
            val isPrinterClass = (0 until dev.interfaceCount).any { idx ->
                dev.getInterface(idx).interfaceClass == UsbConstants.USB_CLASS_PRINTER
            }
            isPrinterClass || (dev.vendorId in KNOWN_THERMAL_PRINTER_VIDS && hasBulkOutEndpoint(dev))
        }
    }

    @JavascriptInterface
    fun getDeviceInfo(): String {
        val localIp = detectLocalIpv4()
        val usbCount = countAllUsbDevices()
        val usbPrinters = findUsbPrinters().size
        val status = guardian.buildGuardianStatusJson(localIp, usbCount, usbPrinters)
        return JSONObject().apply {
            put("model", Build.MODEL ?: "Android")
            put("manufacturer", Build.MANUFACTURER ?: "")
            put("androidRelease", Build.VERSION.RELEASE ?: "14")
            put("sdkInt", Build.VERSION.SDK_INT)
            put("appVersion", BuildConfig.VERSION_NAME)
            put("versionCode", BuildConfig.VERSION_CODE)
            put("localIpv4", localIp)
            put("ipAddress", localIp)
            put("isDeviceOwner", status.optBoolean("isDeviceOwner", false))
            put("isLockTaskActive", status.optBoolean("isLockTaskActive", false))
            put("statusBarDisabled", status.optBoolean("statusBarDisabled", false))
            put("oemHideNavbarSetting", status.optInt("oemHideNavbarSetting", -1))
            put("allowAdbDebugging", status.optBoolean("allowAdbDebugging", true))
            put("kioskTemporarilyPaused", status.optBoolean("kioskTemporarilyPaused", false))
            put("networkType", status.optString("networkType", "NONE"))
            put("uptimeMinutes", status.optLong("uptimeMinutes", 0L))
            put("freeRamMb", status.optLong("freeRamMb", 0L))
            put("memoryFreeMb", status.optLong("memoryFreeMb", 0L))
            put("totalRamMb", status.optLong("totalRamMb", 0L))
            put("usedRamPct", status.optInt("usedRamPct", 0))
            put("batteryPercent", status.optInt("batteryPercent", -1))
            put("batteryPresent", status.optBoolean("batteryPresent", false))
            put("isCharging", status.optBoolean("isCharging", false))
            put("chargingState", status.optString("chargingState", "NO_BATTERY_DC"))
            put("thermalStatus", status.optString("thermalStatus", "UNAVAILABLE"))
            put("thermalStatusCode", status.optInt("thermalStatusCode", -1))
            put("temperatureC", status.optDouble("temperatureC", -1.0))
            put("currentUrl", prefs.getResolvedTargetUrl())
            put("usbDevicesCount", usbCount)
            put("usbPrinterCount", usbPrinters)
            put("deviceMode", prefs.getDeviceMode())
            put("kdsStation", prefs.getKdsStation())
            put("stationId", prefs.getStationId())
            put("kioskStationId", prefs.getKioskStationId())
            put("storeNumber", prefs.getStoreNumber())
            put("serverBase", prefs.getServerBase())
            put("modeConfigured", prefs.isModeConfigured())
            put("hasCustomManagerPin", prefs.hasCustomManagerPin())
        }.toString()
    }

    private fun isCallerOriginTrusted(): Boolean {
        val currentUrl = activity.getCurrentWebViewUrl()
        if (currentUrl.isBlank()) return false
        return OriginSecurityPolicy.isAllowedWebOrigin(
            url = currentUrl,
            configuredServerBase = prefs.getServerBase(),
            customOverrideUrl = prefs.getCustomOverrideUrl()
        )
    }

    @JavascriptInterface
    fun getGuardianStatus(): String {
        return guardian.buildGuardianStatusJson(
            localIpv4 = detectLocalIpv4(),
            usbDevicesCount = countAllUsbDevices(),
            usbPrinterCount = findUsbPrinters().size
        ).toString()
    }

    @JavascriptInterface
    fun installOtaApk(apkUrl: String?, expectedSha256: String?): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject()
                .put("ok", false)
                .put("status", "UNTRUSTED_ORIGIN")
                .put("message", "Operacion OTA bloqueada: origen WebView no autorizado.")
                .toString()
        }
        return guardian.installOtaApk(apkUrl, expectedSha256).toString()
    }

    @JavascriptInterface
    fun installOtaApkWithPin(apkUrl: String?, expectedSha256: String?, managerPin: String?): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject()
                .put("ok", false)
                .put("status", "UNTRUSTED_ORIGIN")
                .put("message", "Operacion OTA bloqueada: origen WebView no autorizado.")
                .toString()
        }
        if (!verifyManagerPin(managerPin)) {
            return JSONObject()
                .put("ok", false)
                .put("status", "INVALID_PIN")
                .put("message", "PIN de Gerente invalido o en enfriamiento.")
                .toString()
        }
        return guardian.installOtaApk(apkUrl, expectedSha256).toString()
    }

    @JavascriptInterface
    fun verifyManagerPin(pin: String?): Boolean {
        if (pinGuard.isLockedOut()) return false
        return if (prefs.verifyManagerPin(pin)) {
            pinGuard.reset()
            true
        } else {
            pinGuard.recordFailedAttempt()
            false
        }
    }

    @JavascriptInterface
    fun setManagerPin(currentPin: String?, newPin: String?): Boolean {
        if (!isCallerOriginTrusted()) return false
        if (pinGuard.isLockedOut()) return false
        if (!prefs.verifyManagerPin(currentPin)) {
            pinGuard.recordFailedAttempt()
            return false
        }
        pinGuard.reset()
        val cleanNew = newPin?.trim().orEmpty()
        return prefs.setManagerPin(cleanNew)
    }

    @JavascriptInterface
    fun setAllowAdbDebugging(enabled: Boolean): Boolean {
        if (!isCallerOriginTrusted()) return false
        prefs.setAllowAdbDebugging(enabled)
        activity.runOnUiThread { guardian.applyGuardianPolicy(activity, forceStartLockTask = false) }
        return true
    }

    @JavascriptInterface
    fun setAllowAdbDebuggingWithPin(enabled: Boolean, managerPin: String?): Boolean {
        if (!isCallerOriginTrusted()) return false
        if (!verifyManagerPin(managerPin)) return false
        prefs.setAllowAdbDebugging(enabled)
        activity.runOnUiThread { guardian.applyGuardianPolicy(activity, forceStartLockTask = false) }
        return true
    }

    @JavascriptInterface
    fun openGuardianPinPrompt() {
        activity.runOnUiThread { activity.showManagerPinGate() }
    }

    @JavascriptInterface
    fun pauseKioskTemporarily(): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.pauseKioskTemporarily() }
        return true
    }

    @JavascriptInterface
    fun showNativeLoader(message: String?): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.showNativeLoaderFromBridge(message) }
        return true
    }

    @JavascriptInterface
    fun hideNativeLoader(): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.hideNativeLoaderFromBridge() }
        return true
    }

    @JavascriptInterface
    fun clearWebViewCache(): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.clearWebViewCache(reloadAfter = false) }
        return true
    }

    @JavascriptInterface
    fun clearWebViewCacheAndReload(): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.clearWebViewCache(reloadAfter = true) }
        return true
    }

    @JavascriptInterface
    fun getOfflineCacheStats(): String {
        val stats = activity.getOfflineCacheStats()
        return JSONObject().apply {
            put("fileCount", stats.fileCount)
            put("totalBytes", stats.totalBytes)
            put("lastCachedAtMs", stats.lastCachedAtMs)
            put("maxBytes", stats.maxBytes)
            put("forceOffline", activity.isForceOfflineForTest())
        }.toString()
    }

    /**
     * Native Android audible chime for KDS new-ticket alerts. Works immediately after boot
     * on batteryless KDS screens even before a first touchscreen tap unlocks WebView AudioContext.
     * Supports differentiated tones: `NEW_ORDER`, `RUSH`, `DRIVE_THRU`.
     */
    @JavascriptInterface
    fun playKdsChime(): Boolean = playKdsChime("NEW_ORDER")

    @JavascriptInterface
    fun playKdsChime(kind: String?): Boolean {
        val cleanKind = kind?.trim()?.uppercase().orEmpty()
        val normalized = when {
            cleanKind.isEmpty() || cleanKind == "NULL" || cleanKind == "UNDEFINED" -> "NEW_ORDER"
            cleanKind == "RUSH" || cleanKind == "URGENT" -> "RUSH"
            cleanKind == "DRIVE_THRU" || cleanKind == "DRIVE-THRU" || cleanKind == "DT" -> "DRIVE_THRU"
            else -> "NEW_ORDER"
        }
        return try {
            val handler = Handler(Looper.getMainLooper())
            when (normalized) {
                "RUSH" -> {
                    val tg = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 100)
                    tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 320)
                    handler.postDelayed({
                        try {
                            tg.startTone(ToneGenerator.TONE_PROP_ACK, 240)
                        } catch (_: Throwable) {
                        }
                    }, 360L)
                    handler.postDelayed({
                        try {
                            tg.release()
                        } catch (_: Throwable) {
                        }
                    }, 720L)
                }
                "DRIVE_THRU" -> {
                    val tg = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 95)
                    tg.startTone(ToneGenerator.TONE_PROP_ACK, 280)
                    handler.postDelayed({
                        try {
                            tg.release()
                        } catch (_: Throwable) {
                        }
                    }, 420L)
                }
                else -> {
                    val tg = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 85)
                    tg.startTone(ToneGenerator.TONE_PROP_BEEP, 220)
                    handler.postDelayed({
                        try {
                            tg.release()
                        } catch (_: Throwable) {
                        }
                    }, 360L)
                }
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Queries real-time ESC/POS printer hardware status (`DLE EOT 1..4`) over RFC1918 LAN TCP :9100
     * to detect paper out, paper near-end, cover open, cutter error, and Epson TM-L90 Taken Sensor wait.
     */
    @JavascriptInterface
    fun queryPrinterStatus(host: String?, port: Int): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject().apply {
                put("ok", false)
                put("reachable", false)
                put("statusSummary", "UNTRUSTED_ORIGIN")
                put("message", "Consulta de impresora bloqueada: origen WebView no autorizado.")
            }.toString()
        }
        val cleanHost = host?.trim().orEmpty()
        if (!isPrivateRfc1918Ipv4(cleanHost)) {
            return JSONObject().apply {
                put("ok", false)
                put("reachable", false)
                put("statusSummary", "BLOCKED_IP")
                put("message", "IP bloqueada: solo se permiten impresoras LAN privadas RFC1918.")
            }.toString()
        }
        if (port !in ALLOWED_PORTS) {
            return JSONObject().apply {
                put("ok", false)
                put("reachable", false)
                put("statusSummary", "BLOCKED_PORT")
                put("message", "Puerto no permitido ($port). Usa 9100, 9101 o 9102.")
            }.toString()
        }

        val startMs = System.currentTimeMillis()
        return try {
            Socket().use { sock ->
                sock.soTimeout = 1000
                sock.connect(InetSocketAddress(cleanHost, port), 2000)
                val out = sock.getOutputStream()
                val inp = sock.getInputStream()

                fun probeStatusByte(n: Int): Int? {
                    return try {
                        out.write(byteArrayOf(0x10, 0x04, n.toByte()))
                        out.flush()
                        val b = inp.read()
                        if (b >= 0) b and 0xFF else null
                    } catch (_: Throwable) {
                        null
                    }
                }

                val n1 = probeStatusByte(1)
                val n2 = probeStatusByte(2)
                val n3 = probeStatusByte(3)
                val n4 = probeStatusByte(4)
                val decoded = EscPosStatusDecoder.decode(n1, n2, n3, n4)
                val latencyMs = System.currentTimeMillis() - startMs

                JSONObject().apply {
                    put("ok", true)
                    put("reachable", true)
                    put("target", "$cleanHost:$port")
                    put("online", decoded.online)
                    put("drawerPinHigh", decoded.drawerPinHigh)
                    put("coverOpen", decoded.coverOpen)
                    put("paperOut", decoded.paperOut)
                    put("paperNearEnd", decoded.paperNearEnd)
                    put("cutterError", decoded.cutterError)
                    put("hasError", decoded.hasError)
                    put("takenSensorWaiting", decoded.takenSensorWaiting)
                    put("statusSummary", decoded.statusSummary)
                    put("latencyMs", latencyMs)
                    put("rawBytesHex", JSONObject().apply {
                        put("n1", n1?.let { "%02X".format(it) } ?: "")
                        put("n2", n2?.let { "%02X".format(it) } ?: "")
                        put("n3", n3?.let { "%02X".format(it) } ?: "")
                        put("n4", n4?.let { "%02X".format(it) } ?: "")
                    })
                    put("message", decoded.message)
                }.toString()
            }
        } catch (e: Throwable) {
            JSONObject().apply {
                put("ok", false)
                put("reachable", false)
                put("target", "$cleanHost:$port")
                put("online", false)
                put("statusSummary", "UNREACHABLE")
                put("latencyMs", System.currentTimeMillis() - startMs)
                put("message", "Sin respuesta en $cleanHost:$port (${e.message ?: "timeout"}). Verifica cable RJ45/IP.")
            }.toString()
        }
    }

    @JavascriptInterface
    fun printEscPosTcp(host: String?, port: Int, base64Data: String?): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "Impresion TCP bloqueada: origen WebView no autorizado.")
            }.toString()
        }
        val cleanHost = host?.trim().orEmpty()
        if (!isPrivateRfc1918Ipv4(cleanHost)) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "IP bloqueada: solo se permiten impresoras LAN privadas (192.168.x.x / 10.x.x.x).")
            }.toString()
        }
        if (port !in ALLOWED_PORTS) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "Puerto no permitido ($port). Usa 9100, 9101 o 9102.")
            }.toString()
        }

        val cleanBase64 = base64Data?.trim().orEmpty()
        if (cleanBase64.isEmpty()) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "Paquete ESC/POS Base64 vacio.")
            }.toString()
        }

        val bytes = try {
            Base64.decode(cleanBase64, Base64.DEFAULT)
        } catch (e: Throwable) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "Error decodificando ESC/POS Base64: ${e.message}")
            }.toString()
        }
        if (bytes.isEmpty() || bytes.size > 65536) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "Tamano de paquete ESC/POS invalido (${bytes.size} bytes).")
            }.toString()
        }

        return try {
            Socket().use { sock ->
                sock.soTimeout = 3000
                sock.connect(InetSocketAddress(cleanHost, port), 2500)
                val out = sock.getOutputStream()
                out.write(bytes)
                out.flush()
            }
            JSONObject().apply {
                put("ok", true)
                put("target", "$cleanHost:$port")
                put("bytesSent", bytes.size)
                put("message", "Impresion directa exitosa en $cleanHost:$port (${bytes.size} bytes ESC/POS).")
            }.toString()
        } catch (e: Throwable) {
            JSONObject().apply {
                put("ok", false)
                put("target", "$cleanHost:$port")
                put("message", "Sin respuesta en $cleanHost:$port (${e.message ?: "timeout"}). Verifica cable RJ45/IP.")
            }.toString()
        }
    }

    @JavascriptInterface
    fun kickCashDrawerTcp(host: String?, port: Int): String {
        val b64 = Base64.encodeToString(DRAWER_DUAL_KICK_BYTES, Base64.NO_WRAP)
        return printEscPosTcp(host, port, b64)
    }

    @JavascriptInterface
    fun kickCashDrawerUsb(): String {
        val b64 = Base64.encodeToString(DRAWER_DUAL_KICK_BYTES, Base64.NO_WRAP)
        return printEscPosUsb(b64)
    }

    @JavascriptInterface
    fun printEscPosUsb(base64Data: String?): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject().put("ok", false).put("message", "Impresion USB bloqueada: origen WebView no autorizado.").toString()
        }
        val usbManager = activity.getSystemService(Context.USB_SERVICE) as? UsbManager
            ?: return JSONObject().put("ok", false).put("message", "UsbManager no disponible.").toString()

        val cleanBase64 = base64Data?.trim().orEmpty()
        if (cleanBase64.isEmpty()) {
            return JSONObject().put("ok", false).put("message", "Paquete ESC/POS Base64 vacio.").toString()
        }
        val bytes = try {
            Base64.decode(cleanBase64, Base64.DEFAULT)
        } catch (e: Throwable) {
            return JSONObject().put("ok", false).put("message", "Error Base64: ${e.message}").toString()
        }
        if (bytes.isEmpty() || bytes.size > 65536) {
            return JSONObject().put("ok", false).put("message", "Tamano de paquete ESC/POS invalido (${bytes.size} bytes).").toString()
        }

        val printers = findUsbPrinters()
        val device = printers.firstOrNull()
            ?: return JSONObject().put("ok", false).put("message", "No se detecto ninguna impresora termica en los puertos USB.").toString()

        if (!usbManager.hasPermission(device)) {
            // Android 12–14 (API 31–34): UsbManager populates EXTRA_DEVICE & EXTRA_PERMISSION_GRANTED
            // on the PendingIntent, requiring FLAG_MUTABLE with an explicit package-scoped Intent.
            val permIntent = Intent(ACTION_USB_PERMISSION).setPackage(activity.packageName)
            val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pi = PendingIntent.getBroadcast(activity, 4015, permIntent, piFlags)
            usbManager.requestPermission(device, pi)
            return JSONObject().apply {
                put("ok", false)
                put("permissionRequested", true)
                put("message", "Acepta el permiso USB en la pantalla de Android y vuelve a tocar Imprimir.")
            }.toString()
        }

        var targetIface: UsbInterface? = null
        var outEp: UsbEndpoint? = null
        for (i in 0 until device.interfaceCount) {
            val iface = device.getInterface(i)
            if (iface.interfaceClass == UsbConstants.USB_CLASS_PRINTER || targetIface == null) {
                for (e in 0 until iface.endpointCount) {
                    val ep = iface.getEndpoint(e)
                    if (ep.direction == UsbConstants.USB_DIR_OUT && ep.type == UsbConstants.USB_ENDPOINT_XFER_BULK) {
                        targetIface = iface
                        outEp = ep
                        break
                    }
                }
            }
            if (targetIface != null && outEp != null) break
        }

        if (targetIface == null || outEp == null) {
            return JSONObject().put("ok", false).put("message", "La impresora USB no expuso canal Bulk OUT.").toString()
        }

        val conn = usbManager.openDevice(device)
            ?: return JSONObject().put("ok", false).put("message", "No se pudo abrir la conexion USB.").toString()

        return try {
            if (!conn.claimInterface(targetIface, true)) {
                return JSONObject().put("ok", false).put("message", "No se pudo reclamar la interfaz USB.").toString()
            }
            var offset = 0
            var iterations = 0
            val chunkSize = 4096
            val maxIterations = (bytes.size / 64) + 128
            while (offset < bytes.size) {
                iterations += 1
                if (iterations > maxIterations) {
                    throw RuntimeException("bulkTransfer excedio maximo de iteraciones en byte $offset")
                }
                val len = minOf(chunkSize, bytes.size - offset)
                val slice = bytes.copyOfRange(offset, offset + len)
                val written = conn.bulkTransfer(outEp, slice, slice.size, 3000)
                if (written <= 0) {
                    throw RuntimeException("bulkTransfer fallo o se detuvo (written=$written) en byte $offset")
                }
                offset += written
            }
            JSONObject().apply {
                put("ok", true)
                put("bytesSent", bytes.size)
                put("message", "Impresion USB exitosa (${device.productName ?: "Impresora USB"}, ${bytes.size} bytes).")
            }.toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("message", "Error imprimiendo por USB: ${e.message}").toString()
        } finally {
            try {
                conn.releaseInterface(targetIface)
            } catch (_: Throwable) {
            }
            conn.close()
        }
    }

    private fun hasBluetoothConnectPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        val granted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.BLUETOOTH_CONNECT
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) return true
        return guardian.tryAutoGrantBluetoothPermission()
    }

    private fun getBluetoothAdapter(): BluetoothAdapter? {
        return try {
            val bm = activity.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            bm?.adapter
        } catch (_: Throwable) {
            null
        }
    }

    @SuppressLint("MissingPermission")
    @JavascriptInterface
    fun listBluetoothPrinters(): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject().put("ok", false).put("printers", JSONArray())
                .put("message", "Consulta Bluetooth bloqueada: origen WebView no autorizado.").toString()
        }
        val adapter = getBluetoothAdapter()
            ?: return JSONObject().put("ok", false).put("printers", JSONArray())
                .put("message", "Este dispositivo no cuenta con adaptador Bluetooth.").toString()
        if (!adapter.isEnabled) {
            return JSONObject().put("ok", false).put("printers", JSONArray())
                .put("message", "Bluetooth esta apagado. Activalo en Ajustes Android y vincula la impresora.").toString()
        }
        if (!hasBluetoothConnectPermission()) {
            return JSONObject().put("ok", false).put("printers", JSONArray())
                .put("message", "Permiso BLUETOOTH_CONNECT no concedido en Android 14.").toString()
        }
        return try {
            val list = JSONArray()
            val bonded = adapter.bondedDevices ?: emptySet()
            for (dev in bonded) {
                val major = dev.bluetoothClass?.majorDeviceClass ?: 0
                val isPrinter = major == BluetoothClass.Device.Major.IMAGING
                list.put(JSONObject().apply {
                    put("name", dev.name ?: "Dispositivo Bluetooth")
                    put("address", dev.address ?: "")
                    put("isLikelyPrinter", isPrinter)
                })
            }
            JSONObject().apply {
                put("ok", true)
                put("printers", list)
                put("message", "Dispositivos Bluetooth vinculados encontrados: ${list.length()}.")
            }.toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("printers", JSONArray())
                .put("message", "Error listando impresoras Bluetooth: ${e.message ?: "desconocido"}").toString()
        }
    }

    @SuppressLint("MissingPermission")
    @JavascriptInterface
    fun printEscPosBluetooth(macAddress: String?, base64Data: String?): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject().put("ok", false)
                .put("message", "Impresion Bluetooth bloqueada: origen WebView no autorizado.").toString()
        }
        val cleanMac = macAddress?.trim()?.uppercase().orEmpty()
        if (!isValidBluetoothMac(cleanMac)) {
            return JSONObject().put("ok", false)
                .put("message", "Direccion MAC Bluetooth invalida (formato esperado AA:BB:CC:DD:EE:FF).").toString()
        }
        val cleanBase64 = base64Data?.trim().orEmpty()
        if (cleanBase64.isEmpty()) {
            return JSONObject().put("ok", false).put("message", "Paquete ESC/POS Base64 vacio.").toString()
        }
        val bytes = try {
            Base64.decode(cleanBase64, Base64.DEFAULT)
        } catch (e: Throwable) {
            return JSONObject().put("ok", false).put("message", "Error decodificando ESC/POS Base64: ${e.message}").toString()
        }
        if (bytes.isEmpty() || bytes.size > 65536) {
            return JSONObject().put("ok", false)
                .put("message", "Tamano de paquete ESC/POS invalido (${bytes.size} bytes).").toString()
        }
        val adapter = getBluetoothAdapter()
            ?: return JSONObject().put("ok", false).put("message", "Adaptador Bluetooth no disponible.").toString()
        if (!adapter.isEnabled) {
            return JSONObject().put("ok", false).put("message", "Bluetooth apagado en el dispositivo.").toString()
        }
        if (!hasBluetoothConnectPermission()) {
            return JSONObject().put("ok", false).put("message", "Permiso BLUETOOTH_CONNECT no concedido.").toString()
        }
        return try {
            val device = adapter.getRemoteDevice(cleanMac)
            val socket = device.createRfcommSocketToServiceRecord(SPP_UUID)
            socket.use { sock ->
                sock.connect()
                val out = sock.outputStream
                out.write(bytes)
                out.flush()
            }
            JSONObject().apply {
                put("ok", true)
                put("target", cleanMac)
                put("bytesSent", bytes.size)
                put("message", "Impresion Bluetooth SPP exitosa en $cleanMac (${bytes.size} bytes ESC/POS).")
            }.toString()
        } catch (e: Throwable) {
            JSONObject().apply {
                put("ok", false)
                put("target", cleanMac)
                put("message", "Error imprimiendo por Bluetooth ($cleanMac): ${e.message ?: "conexion fallida"}.")
            }.toString()
        }
    }

    @JavascriptInterface
    fun scanLanPrinters(subnetPrefix: String?): String {
        if (!isCallerOriginTrusted()) {
            return JSONObject().apply {
                put("ok", false)
                put("scannedSubnet", "")
                put("printers", JSONArray())
                put("message", "Escaneo LAN bloqueado: origen WebView no autorizado.")
            }.toString()
        }
        val localIp = detectLocalIpv4()
        val requestedPrefix = subnetPrefix?.trim().orEmpty()
        val resolvedPrefix = requestedPrefix.ifEmpty {
            val p = localIp.split(".")
            if (p.size == 4) "${p[0]}.${p[1]}.${p[2]}" else "192.168.1"
        }
        if (!isPrivateRfc1918SubnetPrefix(resolvedPrefix)) {
            return JSONObject().apply {
                put("ok", false)
                put("scannedSubnet", resolvedPrefix)
                put("localIpv4", localIp)
                put("printers", JSONArray())
                put("message", "Subred bloqueada: solo se permite escaneo LAN RFC1918 (10.x.x, 172.16-31.x, 192.168.x).")
            }.toString()
        }
        val candidates = LinkedHashSet<String>()
        for (i in 1..254) {
            candidates.add("$resolvedPrefix.$i")
        }
        candidates.addAll(TOAST_FACTORY_IPS)

        val pool = Executors.newFixedThreadPool(24)
        val found = JSONArray()
        return try {
            val tasks = candidates.map { ip ->
                Callable<Pair<String, Long>?> {
                    val start = System.currentTimeMillis()
                    try {
                        Socket().use { s ->
                            s.connect(InetSocketAddress(ip, 9100), 220)
                            Pair("$ip:9100", System.currentTimeMillis() - start)
                        }
                    } catch (_: Throwable) {
                        null
                    }
                }
            }
            val futures = pool.invokeAll(tasks)
            for (f in futures) {
                val res = try { f.get() } catch (_: Throwable) { null }
                if (res != null) {
                    found.put(JSONObject().apply {
                        put("ipPort", res.first)
                        put("latencyMs", res.second)
                    })
                }
            }
            JSONObject().apply {
                put("ok", true)
                put("scannedSubnet", "$resolvedPrefix.1-254")
                put("localIpv4", localIp)
                put("printers", found)
            }.toString()
        } catch (e: Throwable) {
            JSONObject().apply {
                put("ok", false)
                put("scannedSubnet", resolvedPrefix)
                put("printers", JSONArray())
                put("message", "Error escaneando LAN: ${e.message}")
            }.toString()
        } finally {
            pool.shutdownNow()
        }
    }

    @JavascriptInterface
    fun enterKioskMode(): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.enableKioskLock(true) }
        return true
    }

    @JavascriptInterface
    fun exitKioskMode(): Boolean {
        if (!isCallerOriginTrusted()) return false
        activity.runOnUiThread { activity.pauseKioskTemporarily() }
        return true
    }

    @JavascriptInterface
    fun getDeviceMode(): String = prefs.getDeviceMode()

    @JavascriptInterface
    fun getKdsStation(): String = prefs.getKdsStation()

    @JavascriptInterface
    fun setDeviceMode(mode: String?, station: String?): Boolean {
        if (!isCallerOriginTrusted()) return false
        val rawMode = mode?.trim()?.uppercase().orEmpty()
        val isDirectDtMode = rawMode == TerminalPrefs.STATION_DT_WINDOW || rawMode == TerminalPrefs.STATION_DT_PREP
        val cleanMode = when {
            isDirectDtMode || rawMode == "KITCHEN" -> TerminalPrefs.MODE_KDS
            rawMode == TerminalPrefs.MODE_POS ||
                rawMode == TerminalPrefs.MODE_KDS ||
                rawMode == TerminalPrefs.MODE_CFD ||
                rawMode == TerminalPrefs.MODE_KIOSK -> rawMode
            else -> return false
        }

        val rawStation = station?.trim().orEmpty()
        val hasExplicitStation =
            rawStation.isNotEmpty() &&
            !rawStation.equals("null", ignoreCase = true) &&
            !rawStation.equals("undefined", ignoreCase = true)

        when (cleanMode) {
            TerminalPrefs.MODE_KDS -> {
                val resolvedKds = when {
                    isDirectDtMode -> rawMode
                    hasExplicitStation -> TerminalPrefs.normalizeKdsStation(rawStation)
                    else -> prefs.getKdsStation()
                }
                prefs.saveConfiguration(
                    modeConfigured = true,
                    deviceMode = TerminalPrefs.MODE_KDS,
                    kdsStation = resolvedKds,
                    stationId = prefs.getStationId(),
                    storeNumber = prefs.getStoreNumber(),
                    serverBase = prefs.getServerBase(),
                    customOverrideUrl = "",
                    kioskStationId = prefs.getKioskStationId()
                )
            }
            TerminalPrefs.MODE_KIOSK -> {
                val resolvedKiosk = if (hasExplicitStation) {
                    TerminalPrefs.normalizeStationId(rawStation, TerminalPrefs.DEFAULT_KIOSK_STATION_ID)
                } else {
                    prefs.getKioskStationId()
                }
                prefs.saveConfiguration(
                    modeConfigured = true,
                    deviceMode = TerminalPrefs.MODE_KIOSK,
                    kdsStation = prefs.getKdsStation(),
                    stationId = prefs.getStationId(),
                    storeNumber = prefs.getStoreNumber(),
                    serverBase = prefs.getServerBase(),
                    customOverrideUrl = "",
                    kioskStationId = resolvedKiosk
                )
            }
            else -> {
                // MODE_POS or MODE_CFD (both bind to register stationId)
                val resolvedPosStation = if (hasExplicitStation) {
                    TerminalPrefs.normalizeStationId(rawStation)
                } else {
                    prefs.getStationId()
                }
                prefs.saveConfiguration(
                    modeConfigured = true,
                    deviceMode = cleanMode,
                    kdsStation = prefs.getKdsStation(),
                    stationId = resolvedPosStation,
                    storeNumber = prefs.getStoreNumber(),
                    serverBase = prefs.getServerBase(),
                    customOverrideUrl = "",
                    kioskStationId = prefs.getKioskStationId()
                )
            }
        }

        activity.runOnUiThread {
            activity.hideAllNativeOverlays()
            activity.loadConfiguredUrl()
        }
        return true
    }

    @JavascriptInterface
    fun openServerConfigDialog() {
        if (!isCallerOriginTrusted()) return
        activity.runOnUiThread { activity.showServerSelectorDialog() }
    }

    @JavascriptInterface
    fun setTerminalServerUrl(url: String?): Boolean {
        if (!isCallerOriginTrusted()) return false
        val clean = url?.trim().orEmpty()
        if (!OriginSecurityPolicy.isAllowedWebOrigin(clean, prefs.getServerBase(), prefs.getCustomOverrideUrl())) {
            return false
        }
        prefs.setCustomOverrideUrl(clean)
        prefs.setModeConfigured(true)
        activity.runOnUiThread {
            activity.hideAllNativeOverlays()
            activity.loadConfiguredUrl()
        }
        return true
    }

    @JavascriptInterface
    fun getTerminalServerUrl(): String = prefs.getResolvedTargetUrl()
}
