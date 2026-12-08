package com.tacosgavilan.pos

import android.content.Context
import android.net.Uri
import java.net.URLEncoder
import java.security.MessageDigest

data class StoreOption(val number: Int, val label: String)
data class KdsStationOption(val code: String, val label: String)

/**
 * Persistent device role (6 native roles: POS, KDS Cocina, Drive-Thru KDS 1/2, CFD, Kiosk),
 * station, store, server, and Gavilan Guardian security preferences (`v1.3.0`).
 */
class TerminalPrefs(context: Context) {
    companion object {
        const val PREFS_NAME = "gavilan_pos_shell_v1"

        private const val KEY_MODE_CONFIGURED = "mode_configured"
        private const val KEY_DEVICE_MODE = "device_mode"
        private const val KEY_KDS_STATION = "kds_station"
        private const val KEY_STATION_ID = "station_id"
        private const val KEY_KIOSK_STATION_ID = "kiosk_station_id"
        private const val KEY_STORE_NUMBER = "store_number"
        private const val KEY_SERVER_BASE = "server_base"
        private const val KEY_CUSTOM_OVERRIDE_URL = "custom_override_url"
        private const val KEY_LEGACY_SERVER_URL = "server_url"

        // Gavilan Guardian security & kiosk prefs
        private const val KEY_ALLOW_ADB_DEBUGGING = "guardian_allow_adb_debugging"
        private const val KEY_DISALLOW_VOLUME_ADJUST = "guardian_disallow_volume_adjust"
        private const val KEY_MANAGER_PIN_HASH = "guardian_manager_pin_hash"
        private const val KEY_KIOSK_TEMP_PAUSED = "guardian_kiosk_temp_paused"
        private const val KEY_LAST_OTA_STATUS = "guardian_last_ota_status"
        private const val KEY_LAST_SEEN_VERSION_CODE = "last_seen_version_code"

        const val MODE_POS = "POS"
        const val MODE_KDS = "KDS"
        const val MODE_CFD = "CFD"
        const val MODE_KIOSK = "KIOSK"

        const val DEFAULT_STATION_ID = "caja_1"
        const val DEFAULT_KIOSK_STATION_ID = "kiosk_1"
        const val DEFAULT_STORE_NUMBER = 14
        const val DEFAULT_KDS_STATION = "ALL_EXPO"
        const val STATION_DT_WINDOW = "DT_WINDOW"
        const val STATION_DT_PREP = "DT_PREP"

        // Critical Guardian safety defaults
        const val DEFAULT_ALLOW_ADB_DEBUGGING = true
        const val DEFAULT_DISALLOW_VOLUME_ADJUST = false
        const val DEFAULT_MANAGER_PIN = "1994"
        private const val PIN_HASH_SALT = "tacos_gavilan_guardian_v12:"

        // Kitchen general KDS stations (shown when "KDS COCINA" role card is active)
        val KITCHEN_KDS_STATIONS = listOf(
            KdsStationOption("ALL_EXPO", "EXPO / TODO"),
            KdsStationOption("PARRILLA", "PARRILLA"),
            KdsStationOption("LINEA", "LINEA"),
            KdsStationOption("TORTILLAS", "TORTILLAS"),
            KdsStationOption("BEBIDAS", "BEBIDAS")
        )

        // All valid KDS stations including dedicated Drive-Thru 2-KDS stations
        val KDS_STATIONS = KITCHEN_KDS_STATIONS + listOf(
            KdsStationOption(STATION_DT_WINDOW, "DT 1: VENTANILLA"),
            KdsStationOption(STATION_DT_PREP, "DT 2: COCINA DT")
        )

        val VALID_KDS_STATION_CODES = KDS_STATIONS.map { it.code }.toSet()

        val POS_STATION_PRESETS = listOf(
            "caja_1" to "Caja 1",
            "caja_2" to "Caja 2",
            "caja_3" to "Caja 3",
            "caja_4" to "Caja 4",
            "caja_5" to "Caja 5",
            "caja_6" to "Caja 6",
            "caja_7" to "Caja 7",
            "drive_thru_1" to "DT 1",
            "drive_thru_2" to "DT 2"
        )

        val KIOSK_STATION_PRESETS = listOf(
            "kiosk_1" to "Kiosco 1",
            "kiosk_2" to "Kiosco 2",
            "kiosk_3" to "Kiosco 3"
        )

        // Official Tacos Gavilan active stores (internal operational names, default #14 Lynwood)
        val STORE_OPTIONS = listOf(
            StoreOption(1, "#1 — Rialto"),
            StoreOption(3, "#3 — West Covina"),
            StoreOption(4, "#4 — Azusa"),
            StoreOption(5, "#5 — LA Broadway"),
            StoreOption(6, "#6 — LA Central"),
            StoreOption(7, "#7 — Slauson"),
            StoreOption(8, "#8 — Hollywood"),
            StoreOption(9, "#9 — Santa Ana"),
            StoreOption(10, "#10 — La Puente"),
            StoreOption(11, "#11 — Huntington Park"),
            StoreOption(12, "#12 — Norwalk"),
            StoreOption(13, "#13 — Bell"),
            StoreOption(14, "#14 — Lynwood"),
            StoreOption(15, "#15 — South Gate"),
            StoreOption(16, "#16 — Downey")
        )

        val VALID_STORE_NUMBERS: Set<Int> = STORE_OPTIONS.map { it.number }.toSet()

        fun normalizeDeviceMode(raw: String?): String {
            return when (raw?.trim()?.uppercase()) {
                MODE_KDS, "KITCHEN", STATION_DT_WINDOW, STATION_DT_PREP -> MODE_KDS
                MODE_CFD, "CUSTOMER_DISPLAY" -> MODE_CFD
                MODE_KIOSK, "SELF_ORDER", "KIOSCO" -> MODE_KIOSK
                else -> MODE_POS
            }
        }

        fun normalizeKdsStation(raw: String?): String {
            val upper = raw?.trim()?.uppercase().orEmpty()
            return when (upper) {
                "EXPO", "ALL", "TODO", "KITCHEN" -> DEFAULT_KDS_STATION
                "DT_1", "DT1", "WINDOW", "VENTANILLA", "DRIVE_THRU_WINDOW" -> STATION_DT_WINDOW
                "DT_2", "DT2", "PREP", "COCINA_DT", "DRIVE_THRU_PREP" -> STATION_DT_PREP
                else -> if (upper in VALID_KDS_STATION_CODES) upper else DEFAULT_KDS_STATION
            }
        }

        fun isDriveThruKdsStation(station: String?): Boolean {
            val normalized = normalizeKdsStation(station)
            return normalized == STATION_DT_WINDOW || normalized == STATION_DT_PREP
        }

        fun normalizeStationId(raw: String?, fallback: String = DEFAULT_STATION_ID): String {
            val cleaned = raw?.trim()?.replace(Regex("[^a-zA-Z0-9_-]"), "").orEmpty()
            return cleaned.ifEmpty { fallback }
        }

        fun normalizeStoreNumber(raw: Int): Int {
            if (raw in VALID_STORE_NUMBERS) return raw
            if (raw == 2) return DEFAULT_STORE_NUMBER
            val clamped = raw.coerceIn(1, 16)
            return if (clamped in VALID_STORE_NUMBERS) clamped else DEFAULT_STORE_NUMBER
        }

        fun normalizeServerBase(raw: String?): String {
            val cleaned = raw?.trim()?.trimEnd('/').orEmpty()
            return if (cleaned.startsWith("http://") || cleaned.startsWith("https://")) {
                cleaned
            } else {
                BuildConfig.DEFAULT_LOCAL_BASE
            }
        }

        fun hashPin(rawPin: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val bytes = digest.digest((PIN_HASH_SALT + rawPin.trim()).toByteArray(Charsets.UTF_8))
            return bytes.joinToString("") { "%02x".format(it) }
        }

        fun isValidPinFormat(rawPin: String?): Boolean {
            val clean = rawPin?.trim().orEmpty()
            return clean.length in 4..8 && clean.all { it.isDigit() }
        }

        fun buildTargetUrl(
            deviceMode: String,
            kdsStation: String,
            stationId: String,
            storeNumber: Int,
            serverBase: String,
            customOverrideUrl: String = "",
            kioskStationId: String = DEFAULT_KIOSK_STATION_ID
        ): String {
            val cleanOverride = customOverrideUrl.trim()
            if (cleanOverride.startsWith("http://") || cleanOverride.startsWith("https://")) {
                return cleanOverride
            }
            val base = normalizeServerBase(serverBase)
            val store = normalizeStoreNumber(storeNumber)
            return when (normalizeDeviceMode(deviceMode)) {
                MODE_KDS -> {
                    val normalizedStation = normalizeKdsStation(kdsStation)
                    val kdsModeParam = when (normalizedStation) {
                        STATION_DT_WINDOW -> STATION_DT_WINDOW
                        STATION_DT_PREP -> STATION_DT_PREP
                        else -> "KITCHEN"
                    }
                    val st = URLEncoder.encode(normalizedStation, "UTF-8")
                    "$base/gavilan-pos/kds?mode=$kdsModeParam&station=$st&store=$store"
                }
                MODE_CFD -> {
                    val st = URLEncoder.encode(normalizeStationId(stationId), "UTF-8")
                    "$base/gavilan-pos/cfd?station=$st&store=$store"
                }
                MODE_KIOSK -> {
                    val st = URLEncoder.encode(normalizeStationId(kioskStationId, DEFAULT_KIOSK_STATION_ID), "UTF-8")
                    "$base/gavilan-pos/kiosk?station=$st&store=$store"
                }
                else -> {
                    val st = URLEncoder.encode(normalizeStationId(stationId), "UTF-8")
                    "$base/gavilan-pos/terminal?station=$st&store=$store"
                }
            }
        }
    }

    private val sp = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isModeConfigured(): Boolean = sp.getBoolean(KEY_MODE_CONFIGURED, false)

    fun setModeConfigured(configured: Boolean) {
        sp.edit().putBoolean(KEY_MODE_CONFIGURED, configured).apply()
    }

    fun getDeviceMode(): String = normalizeDeviceMode(sp.getString(KEY_DEVICE_MODE, MODE_POS))

    fun setDeviceMode(mode: String) {
        sp.edit().putString(KEY_DEVICE_MODE, normalizeDeviceMode(mode)).apply()
    }

    fun getKdsStation(): String = normalizeKdsStation(sp.getString(KEY_KDS_STATION, DEFAULT_KDS_STATION))

    fun setKdsStation(station: String) {
        sp.edit().putString(KEY_KDS_STATION, normalizeKdsStation(station)).apply()
    }

    fun getStationId(): String = normalizeStationId(sp.getString(KEY_STATION_ID, DEFAULT_STATION_ID))

    fun setStationId(stationId: String) {
        sp.edit().putString(KEY_STATION_ID, normalizeStationId(stationId)).apply()
    }

    fun getKioskStationId(): String =
        normalizeStationId(sp.getString(KEY_KIOSK_STATION_ID, DEFAULT_KIOSK_STATION_ID), DEFAULT_KIOSK_STATION_ID)

    fun setKioskStationId(stationId: String) {
        sp.edit().putString(KEY_KIOSK_STATION_ID, normalizeStationId(stationId, DEFAULT_KIOSK_STATION_ID)).apply()
    }

    fun getStoreNumber(): Int = normalizeStoreNumber(sp.getInt(KEY_STORE_NUMBER, DEFAULT_STORE_NUMBER))

    fun setStoreNumber(storeNumber: Int) {
        sp.edit().putInt(KEY_STORE_NUMBER, normalizeStoreNumber(storeNumber)).apply()
    }

    fun getServerBase(): String {
        val saved = sp.getString(KEY_SERVER_BASE, null)
        if (!saved.isNullOrBlank()) {
            return normalizeServerBase(saved)
        }
        val legacy = sp.getString(KEY_LEGACY_SERVER_URL, null)?.trim().orEmpty()
        if (legacy.startsWith("http://") || legacy.startsWith("https://")) {
            try {
                val parsed = Uri.parse(legacy)
                val scheme = parsed.scheme
                val authority = parsed.encodedAuthority
                if (!scheme.isNullOrBlank() && !authority.isNullOrBlank()) {
                    return "$scheme://$authority"
                }
            } catch (_: Throwable) {
                // Fallback to default local base below
            }
        }
        return BuildConfig.DEFAULT_LOCAL_BASE
    }

    fun setServerBase(base: String) {
        sp.edit().putString(KEY_SERVER_BASE, normalizeServerBase(base)).apply()
    }

    fun getCustomOverrideUrl(): String = sp.getString(KEY_CUSTOM_OVERRIDE_URL, "")?.trim().orEmpty()

    fun setCustomOverrideUrl(url: String) {
        sp.edit().putString(KEY_CUSTOM_OVERRIDE_URL, url.trim()).apply()
    }

    // --- Gavilan Guardian Security Preferences ---

    fun isAllowAdbDebugging(): Boolean =
        sp.getBoolean(KEY_ALLOW_ADB_DEBUGGING, DEFAULT_ALLOW_ADB_DEBUGGING)

    fun setAllowAdbDebugging(allow: Boolean) {
        sp.edit().putBoolean(KEY_ALLOW_ADB_DEBUGGING, allow).apply()
    }

    fun isDisallowVolumeAdjust(): Boolean =
        sp.getBoolean(KEY_DISALLOW_VOLUME_ADJUST, DEFAULT_DISALLOW_VOLUME_ADJUST)

    fun setDisallowVolumeAdjust(disallow: Boolean) {
        sp.edit().putBoolean(KEY_DISALLOW_VOLUME_ADJUST, disallow).apply()
    }

    fun isKioskTemporarilyPaused(): Boolean = sp.getBoolean(KEY_KIOSK_TEMP_PAUSED, false)

    fun setKioskTemporarilyPaused(paused: Boolean) {
        sp.edit().putBoolean(KEY_KIOSK_TEMP_PAUSED, paused).apply()
    }

    fun verifyManagerPin(candidate: String?): Boolean {
        val clean = candidate?.trim().orEmpty()
        if (clean.isEmpty()) return false
        val storedHash = sp.getString(KEY_MANAGER_PIN_HASH, null)
        val expectedHash = if (storedHash.isNullOrBlank()) hashPin(DEFAULT_MANAGER_PIN) else storedHash
        return hashPin(clean).equals(expectedHash, ignoreCase = true)
    }

    fun setManagerPin(newPin: String): Boolean {
        if (!isValidPinFormat(newPin)) return false
        sp.edit().putString(KEY_MANAGER_PIN_HASH, hashPin(newPin)).apply()
        return true
    }

    fun hasCustomManagerPin(): Boolean = !sp.getString(KEY_MANAGER_PIN_HASH, null).isNullOrBlank()

    fun getLastOtaStatus(): String = sp.getString(KEY_LAST_OTA_STATUS, "") ?: ""

    fun setLastOtaStatus(statusJson: String) {
        sp.edit().putString(KEY_LAST_OTA_STATUS, statusJson).apply()
    }

    fun getLastSeenVersionCode(): Int = sp.getInt(KEY_LAST_SEEN_VERSION_CODE, 0)

    fun setLastSeenVersionCode(versionCode: Int) {
        sp.edit().putInt(KEY_LAST_SEEN_VERSION_CODE, versionCode).apply()
    }

    fun getResolvedTargetUrl(): String = buildTargetUrl(
        deviceMode = getDeviceMode(),
        kdsStation = getKdsStation(),
        stationId = getStationId(),
        storeNumber = getStoreNumber(),
        serverBase = getServerBase(),
        customOverrideUrl = getCustomOverrideUrl(),
        kioskStationId = getKioskStationId()
    )

    /** Backwards-compatible alias used by WebView loader and JS bridge. */
    fun getServerUrl(): String = getResolvedTargetUrl()

    fun setServerUrl(url: String) {
        setCustomOverrideUrl(url)
    }

    fun saveConfiguration(
        modeConfigured: Boolean,
        deviceMode: String,
        kdsStation: String,
        stationId: String,
        storeNumber: Int,
        serverBase: String,
        customOverrideUrl: String,
        kioskStationId: String = getKioskStationId()
    ) {
        sp.edit()
            .putBoolean(KEY_MODE_CONFIGURED, modeConfigured)
            .putString(KEY_DEVICE_MODE, normalizeDeviceMode(deviceMode))
            .putString(KEY_KDS_STATION, normalizeKdsStation(kdsStation))
            .putString(KEY_STATION_ID, normalizeStationId(stationId))
            .putString(KEY_KIOSK_STATION_ID, normalizeStationId(kioskStationId, DEFAULT_KIOSK_STATION_ID))
            .putInt(KEY_STORE_NUMBER, normalizeStoreNumber(storeNumber))
            .putString(KEY_SERVER_BASE, normalizeServerBase(serverBase))
            .putString(KEY_CUSTOM_OVERRIDE_URL, customOverrideUrl.trim())
            .apply()
    }
}
