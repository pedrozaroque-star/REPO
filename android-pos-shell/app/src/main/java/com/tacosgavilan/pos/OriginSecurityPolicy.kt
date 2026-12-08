package com.tacosgavilan.pos

import java.net.URI

/**
 * Pure URL / origin allowlist and ESC/POS DLE EOT 1..4 status decoder for Gavilan Guardian v1.3.1.
 * Kept 100% pure JVM (no Android Uri stubs) so every rule is deterministically verified in JUnit.
 */
object OriginSecurityPolicy {

    private val OFFICIAL_HTTPS_HOSTS = setOf(
        "tacosgavilan.com",
        "tacosgavilan.vercel.app"
    )

    private fun extractHostAndScheme(rawUrl: String?): Pair<String, String>? {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty()) return null
        return try {
            val uri = URI(clean)
            val scheme = uri.scheme?.lowercase().orEmpty()
            val host = uri.host?.lowercase().orEmpty()
            if (scheme.isEmpty() || host.isEmpty()) null else Pair(scheme, host)
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Checks whether a navigation or JS bridge caller origin is authorized inside the Kiosk WebView:
     * - `about:blank` (safe internal blank document)
     * - Configured `serverBase` (and explicit `customOverrideUrl` if set) exact origin match
     * - `tacosgavilan.com` and any `tacosgavilan.com` subdomain over HTTPS
     * - `tacosgavilan.vercel.app` over HTTPS
     * - Private RFC1918 LAN IPv4 hosts (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`) over HTTP/HTTPS
     */
    fun isAllowedWebOrigin(
        url: String?,
        configuredServerBase: String,
        customOverrideUrl: String = ""
    ): Boolean {
        val clean = url?.trim().orEmpty()
        if (clean.equals("about:blank", ignoreCase = true)) return true

        val parsed = extractHostAndScheme(clean) ?: return false
        val (scheme, host) = parsed
        if (scheme != "http" && scheme != "https") return false

        // 1. Official Tacos Gavilan domains (HTTPS strictly required)
        if (scheme == "https") {
            if (host in OFFICIAL_HTTPS_HOSTS || host.endsWith(".tacosgavilan.com")) {
                return true
            }
        }

        // 2. Private RFC1918 LAN servers / Store Edge Hubs (HTTP or HTTPS)
        if (HardwareBridge.isPrivateRfc1918Ipv4(host)) {
            return true
        }

        // 3. Exact match with configured serverBase origin (scheme + host)
        val cfgBase = extractHostAndScheme(configuredServerBase)
        if (cfgBase != null && cfgBase.first == scheme && cfgBase.second == host) {
            return true
        }

        // 4. Exact match with explicit custom override URL origin (if configured by manager)
        val cfgOverride = extractHostAndScheme(customOverrideUrl)
        if (cfgOverride != null && cfgOverride.first == scheme && cfgOverride.second == host) {
            return true
        }

        return false
    }

    /**
     * Checks whether a URL belongs to a trusted Tacos Gavilan / private RFC1918 LAN origin
     * suitable for offline disk caching (rejects `about:blank`, `chrome-error://`, Supabase, and public third-party hosts).
     */
    fun isTrustedAppUrl(
        url: String?,
        configuredServerBase: String = BuildConfig.DEFAULT_LOCAL_BASE,
        customOverrideUrl: String = ""
    ): Boolean {
        val clean = url?.trim().orEmpty()
        if (clean.isEmpty() || clean.equals("about:blank", ignoreCase = true)) return false
        return isAllowedWebOrigin(clean, configuredServerBase, customOverrideUrl)
    }

    /**
     * Enforces HTTPS for all non-RFC1918 OTA APK download URLs.
     * Private RFC1918 LAN hosts (e.g. Store Edge Hub) may serve SHA-256 verified APKs over HTTP or HTTPS.
     */
    fun isAllowedOtaUrl(url: String?): Boolean {
        val parsed = extractHostAndScheme(url) ?: return false
        val (scheme, host) = parsed
        return when (scheme) {
            "https" -> true
            "http" -> HardwareBridge.isPrivateRfc1918Ipv4(host)
            else -> false
        }
    }
}

/**
 * Pure decoder for ESC/POS Real-Time Status Transmission (`DLE EOT 1..4`) responses from
 * Toast TP200, Epson TM-T88, and Epson TM-L90 thermal/label printers.
 */
object EscPosStatusDecoder {
    data class DecodedStatus(
        val online: Boolean,
        val drawerPinHigh: Boolean,
        val coverOpen: Boolean,
        val paperOut: Boolean,
        val paperNearEnd: Boolean,
        val cutterError: Boolean,
        val hasError: Boolean,
        val takenSensorWaiting: Boolean,
        val statusSummary: String,
        val message: String
    )

    fun decode(n1: Int?, n2: Int?, n3: Int?, n4: Int?): DecodedStatus {
        val b1 = n1 ?: -1
        val b2 = n2 ?: -1
        val b3 = n3 ?: -1
        val b4 = n4 ?: -1

        // If the printer accepted TCP :9100 but did not emit DLE EOT bytes (some budget thermal units),
        // report reachable/unknown cleanly rather than false-positive errors.
        if (b1 < 0 && b2 < 0 && b3 < 0 && b4 < 0) {
            return DecodedStatus(
                online = true,
                drawerPinHigh = false,
                coverOpen = false,
                paperOut = false,
                paperNearEnd = false,
                cutterError = false,
                hasError = false,
                takenSensorWaiting = false,
                statusSummary = "ONLINE_NO_TELEMETRY",
                message = "Impresora conectada en puerto TCP :9100 (sin respuesta DLE EOT; lista para imprimir)."
            )
        }

        val drawerPinHigh = b1 >= 0 && (b1 and 0x04) != 0
        val offlineBit = b1 >= 0 && (b1 and 0x08) != 0
        val waitingRecoveryBit = b1 >= 0 && (b1 and 0x20) != 0

        val coverOpen = b2 >= 0 && (b2 and 0x04) != 0
        val paperStopBit = b2 >= 0 && (b2 and 0x20) != 0
        val offlineErrorBit = b2 >= 0 && (b2 and 0x40) != 0

        val cutterError = b3 >= 0 && (b3 and 0x08) != 0
        val unrecoverableError = b3 >= 0 && (b3 and 0x20) != 0
        val autoRecoverableError = b3 >= 0 && (b3 and 0x40) != 0

        val paperNearEnd = b4 >= 0 && (b4 and 0x0C) == 0x0C
        val paperSensorOut = b4 >= 0 && (b4 and 0x60) == 0x60

        val paperOut = paperStopBit || paperSensorOut
        val hasError = offlineErrorBit || cutterError || unrecoverableError || autoRecoverableError
        // Epson TM-L90 Taken Sensor (peeler): printer reports offline / waiting-for-label removal
        // while cover is closed, paper is loaded, and no hardware error bits are set.
        val takenSensorWaiting = (offlineBit || waitingRecoveryBit) && !coverOpen && !paperOut && !hasError
        val online = !offlineBit && !coverOpen && !paperOut && !hasError

        val summary = when {
            coverOpen -> "COVER_OPEN"
            paperOut -> "PAPER_OUT"
            cutterError -> "CUTTER_ERROR"
            hasError -> "PRINTER_ERROR"
            takenSensorWaiting -> "TAKEN_SENSOR_WAITING"
            paperNearEnd -> "PAPER_NEAR_END"
            else -> "READY"
        }

        val msg = when (summary) {
            "COVER_OPEN" -> "Tapa de impresora abierta. Cierra la cubierta."
            "PAPER_OUT" -> "Sin papel o rollo de etiquetas agotado."
            "CUTTER_ERROR" -> "Error en cortador automatico (revisar atasco de papel)."
            "PRINTER_ERROR" -> "Impresora reporta error de hardware (revisar LED/atasco)."
            "TAKEN_SENSOR_WAITING" -> "Etiqueta pendiente en Taken Sensor (retira la etiqueta en Epson TM-L90)."
            "PAPER_NEAR_END" -> "Impresora lista, pero rollo de papel por terminarse."
            else -> "Impresora en linea y lista (papel OK, tapa cerrada)."
        }

        return DecodedStatus(
            online = online,
            drawerPinHigh = drawerPinHigh,
            coverOpen = coverOpen,
            paperOut = paperOut,
            paperNearEnd = paperNearEnd,
            cutterError = cutterError,
            hasError = hasError,
            takenSensorWaiting = takenSensorWaiting,
            statusSummary = summary,
            message = msg
        )
    }
}
