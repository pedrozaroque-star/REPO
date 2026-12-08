package com.tacosgavilan.pos

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalPrefsTest {

    @Test
    fun buildsPosTerminalUrl() {
        val url = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_POS,
            kdsStation = TerminalPrefs.DEFAULT_KDS_STATION,
            stationId = "caja_1",
            storeNumber = 14,
            serverBase = "http://192.168.0.204:3000"
        )
        assertEquals("http://192.168.0.204:3000/gavilan-pos/terminal?station=caja_1&store=14", url)
    }

    @Test
    fun buildsAllSixNativeRoleUrls() {
        val kitchen = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_KDS,
            kdsStation = "PARRILLA",
            stationId = "caja_1",
            storeNumber = 14,
            serverBase = "http://192.168.0.204:3000"
        )
        val dtWindow = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_KDS,
            kdsStation = TerminalPrefs.STATION_DT_WINDOW,
            stationId = "caja_1",
            storeNumber = 6,
            serverBase = "http://192.168.0.204:3000/"
        )
        val dtPrep = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_KDS,
            kdsStation = TerminalPrefs.STATION_DT_PREP,
            stationId = "caja_1",
            storeNumber = 6,
            serverBase = "https://tacosgavilan.vercel.app"
        )
        val cfd = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_CFD,
            kdsStation = "ALL_EXPO",
            stationId = "caja_2",
            storeNumber = 14,
            serverBase = "http://192.168.0.204:3000"
        )
        val kiosk = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_KIOSK,
            kdsStation = "ALL_EXPO",
            stationId = "caja_1",
            storeNumber = 14,
            serverBase = "http://192.168.0.204:3000",
            kioskStationId = "kiosk_2"
        )

        assertEquals("http://192.168.0.204:3000/gavilan-pos/kds?mode=KITCHEN&station=PARRILLA&store=14", kitchen)
        assertEquals("http://192.168.0.204:3000/gavilan-pos/kds?mode=DT_WINDOW&station=DT_WINDOW&store=6", dtWindow)
        assertEquals("https://tacosgavilan.vercel.app/gavilan-pos/kds?mode=DT_PREP&station=DT_PREP&store=6", dtPrep)
        assertEquals("http://192.168.0.204:3000/gavilan-pos/cfd?station=caja_2&store=14", cfd)
        assertEquals("http://192.168.0.204:3000/gavilan-pos/kiosk?station=kiosk_2&store=14", kiosk)
        assertTrue(TerminalPrefs.isDriveThruKdsStation("DT_WINDOW"))
        assertTrue(TerminalPrefs.isDriveThruKdsStation("DT_PREP"))
        assertFalse(TerminalPrefs.isDriveThruKdsStation("PARRILLA"))
    }

    @Test
    fun respectsCustomOverrideUrlAndClampsStoreNumber() {
        val overrideUrl = TerminalPrefs.buildTargetUrl(
            deviceMode = TerminalPrefs.MODE_POS,
            kdsStation = "ALL_EXPO",
            stationId = "caja_1",
            storeNumber = 99,
            serverBase = "http://192.168.0.204:3000",
            customOverrideUrl = "https://tacosgavilan.vercel.app/gavilan-pos/kds?mode=KITCHEN&station=PARRILLA&store=14"
        )
        assertEquals("https://tacosgavilan.vercel.app/gavilan-pos/kds?mode=KITCHEN&station=PARRILLA&store=14", overrideUrl)
        assertEquals(16, TerminalPrefs.normalizeStoreNumber(99))
        assertEquals(1, TerminalPrefs.normalizeStoreNumber(0))
        // Phantom store #2 does not exist (15 active stores: 1, 3..16) -> must fall back to #14 Lynwood
        assertEquals(TerminalPrefs.DEFAULT_STORE_NUMBER, TerminalPrefs.normalizeStoreNumber(2))
        assertEquals(15, TerminalPrefs.VALID_STORE_NUMBERS.size)
        assertFalse(2 in TerminalPrefs.VALID_STORE_NUMBERS)
        for (s in TerminalPrefs.STORE_OPTIONS) {
            assertEquals(s.number, TerminalPrefs.normalizeStoreNumber(s.number))
        }
    }

    @Test
    fun validatesPinHashingAndGuardianSafeDefaults() {
        assertTrue("ADB debugging MUST remain enabled by default", TerminalPrefs.DEFAULT_ALLOW_ADB_DEBUGGING)
        assertFalse("Volume adjustment MUST remain unlocked by default for KDS audio", TerminalPrefs.DEFAULT_DISALLOW_VOLUME_ADJUST)
        assertEquals("1994", TerminalPrefs.DEFAULT_MANAGER_PIN)

        val h1 = TerminalPrefs.hashPin("1994")
        val h2 = TerminalPrefs.hashPin("1994")
        val h3 = TerminalPrefs.hashPin("2026")
        assertEquals(64, h1.length)
        assertEquals(h1, h2)
        assertNotEquals(h1, h3)

        assertTrue(TerminalPrefs.isValidPinFormat("1994"))
        assertTrue(TerminalPrefs.isValidPinFormat("12345678"))
        assertFalse(TerminalPrefs.isValidPinFormat("123"))
        assertFalse(TerminalPrefs.isValidPinFormat("12ab"))
    }

    @Test
    fun normalizesStationAndModeAliasesCleanly() {
        assertEquals("ALL_EXPO", TerminalPrefs.normalizeKdsStation("EXPO"))
        assertEquals("DT_WINDOW", TerminalPrefs.normalizeKdsStation("ventanilla"))
        assertEquals("DT_PREP", TerminalPrefs.normalizeKdsStation("cocina_dt"))
        assertEquals("PARRILLA", TerminalPrefs.normalizeKdsStation("parrilla"))
        assertEquals("CFD", TerminalPrefs.normalizeDeviceMode("cfd"))
        assertEquals("KIOSK", TerminalPrefs.normalizeDeviceMode("kiosco"))
        assertEquals("KDS", TerminalPrefs.normalizeDeviceMode("kitchen"))
        assertEquals("caja_1", TerminalPrefs.normalizeStationId("  "))
        assertEquals("caja_2", TerminalPrefs.normalizeStationId("caja_2!@#"))
    }

    @Test
    fun rejectsPublicAndNonRfc1918SubnetsForLanScan() {
        assertTrue(HardwareBridge.isPrivateRfc1918SubnetPrefix("192.168.0"))
        assertTrue(HardwareBridge.isPrivateRfc1918SubnetPrefix("192.168.192"))
        assertTrue(HardwareBridge.isPrivateRfc1918SubnetPrefix("10.0.0"))
        assertTrue(HardwareBridge.isPrivateRfc1918SubnetPrefix("10.255.255"))
        assertTrue(HardwareBridge.isPrivateRfc1918SubnetPrefix("172.16.0"))
        assertTrue(HardwareBridge.isPrivateRfc1918SubnetPrefix("172.31.255"))

        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("8.8.8"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("1.1.1"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("169.254.169"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("127.0.0"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("172.15.0"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("172.32.0"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("192.167.1"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("192.168.0.1"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("192.168.256"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix("evil.example"))
        assertFalse(HardwareBridge.isPrivateRfc1918SubnetPrefix(""))
    }

    @Test
    fun enforcesFiveAttemptThirtySecondPinLockoutAndReset() {
        val guard = PinAttemptGuard(maxAttempts = 5, lockoutDurationMs = 30_000L)
        var now = 1_000_000L

        for (attempt in 1..4) {
            val res = guard.recordFailedAttempt(now)
            assertFalse("Should not lock out on attempt $attempt", res.lockedOut)
            assertEquals(attempt, res.failedAttempts)
            assertEquals(0L, guard.getRemainingLockoutMs(now))
            now += 1000L
        }

        val fifth = guard.recordFailedAttempt(now)
        assertTrue("5th wrong attempt MUST trigger lockout", fifth.lockedOut)
        assertEquals(30_000L, fifth.remainingLockoutMs)
        assertTrue(guard.isLockedOut(now + 10_000L))
        assertEquals(20_000L, guard.getRemainingLockoutMs(now + 10_000L))

        assertFalse(guard.isLockedOut(now + 30_000L))
        assertEquals(0L, guard.getRemainingLockoutMs(now + 30_000L))

        for (i in 1..5) guard.recordFailedAttempt(now + 40_000L)
        assertTrue(guard.isLockedOut(now + 40_001L))
        guard.reset()
        assertFalse(guard.isLockedOut(now + 40_001L))
        assertEquals(0L, guard.getRemainingLockoutMs(now + 40_001L))
    }

    @Test
    fun mapsHardwareBumpBarKeysAndBuildsSafeDispatchJs() {
        val topDigit1 = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_1)
        val numpadDigit9 = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_9)
        val enter = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_ENTER)
        val numpadEnter = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_ENTER)
        val recall = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_R)
        val allDay = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_A)
        val pullForward = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_P)
        val prevPage = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_DPAD_LEFT)
        val nextPage = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_DPAD_RIGHT)
        val pageUp = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_PAGE_UP)
        val pageDown = BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_PAGE_DOWN)

        assertNotNull(topDigit1)
        assertEquals("1", topDigit1!!.key)
        assertNotNull(numpadDigit9)
        assertEquals("9", numpadDigit9!!.key)
        assertNotNull(enter)
        assertEquals("ENTER", enter!!.key)
        assertEquals("Enter", enter.domKey)
        assertNotNull(numpadEnter)
        assertEquals("ENTER", numpadEnter!!.key)
        assertEquals("R", recall!!.key)
        assertEquals("A", allDay!!.key)
        assertEquals("P", pullForward!!.key)
        assertEquals("PREV_PAGE", prevPage!!.key)
        assertEquals("ArrowLeft", prevPage.domKey)
        assertEquals("NEXT_PAGE", nextPage!!.key)
        assertEquals("ArrowRight", nextPage.domKey)
        assertEquals("PREV_PAGE", pageUp!!.key)
        assertEquals("NEXT_PAGE", pageDown!!.key)
        assertNull(BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_VOLUME_UP))
        assertNull(BumpBarMapper.mapKeyCode(KeyEvent.KEYCODE_Z))

        val js = BumpBarMapper.buildDispatchJs(enter)
        assertTrue(js.contains("CustomEvent('gavilan-bump-key'"))
        assertTrue(js.contains("key:'ENTER'"))
        assertTrue(js.contains("domKey:'Enter'"))
        assertTrue(js.contains("tag==='INPUT'"))
    }

    @Test
    fun enforcesWebOriginAllowlistAndOtaHttpsPolicy() {
        val localBase = "http://192.168.0.204:3000"

        // Allowed WebView origins
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("http://192.168.0.204:3000/gavilan-pos/terminal", localBase))
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("http://10.0.1.50:3000/gavilan-pos/kds", localBase))
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("http://172.16.0.10:3000/gavilan-pos/cfd", localBase))
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("https://tacosgavilan.com/gavilan-pos/kiosk", localBase))
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("https://pos.tacosgavilan.com/gavilan-pos/terminal", localBase))
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("https://tacosgavilan.vercel.app/gavilan-pos/kds", localBase))
        assertTrue(OriginSecurityPolicy.isAllowedWebOrigin("about:blank", localBase))

        // Blocked WebView origins (phishing, suffix spoof, cleartext public, dangerous schemes)
        assertFalse(OriginSecurityPolicy.isAllowedWebOrigin("https://evil.example.com/phish", localBase))
        assertFalse(OriginSecurityPolicy.isAllowedWebOrigin("https://evil-tacosgavilan.com/", localBase))
        assertFalse(OriginSecurityPolicy.isAllowedWebOrigin("http://tacosgavilan.com/gavilan-pos", localBase))
        assertFalse(OriginSecurityPolicy.isAllowedWebOrigin("http://8.8.8.8/admin", localBase))
        assertFalse(OriginSecurityPolicy.isAllowedWebOrigin("javascript:alert(1)", localBase))
        assertFalse(OriginSecurityPolicy.isAllowedWebOrigin("file:///etc/hosts", localBase))

        // OTA HTTPS enforcement for non-RFC1918 hosts
        assertTrue(OriginSecurityPolicy.isAllowedOtaUrl("https://tacosgavilan.com/releases/app.apk"))
        assertTrue(OriginSecurityPolicy.isAllowedOtaUrl("https://tacosgavilan.vercel.app/app.apk"))
        assertTrue(OriginSecurityPolicy.isAllowedOtaUrl("http://192.168.0.204:3000/dist/app.apk"))
        assertTrue(OriginSecurityPolicy.isAllowedOtaUrl("http://10.0.0.5/app.apk"))
        assertFalse(OriginSecurityPolicy.isAllowedOtaUrl("http://tacosgavilan.com/releases/app.apk"))
        assertFalse(OriginSecurityPolicy.isAllowedOtaUrl("http://8.8.8.8/app.apk"))
        assertFalse(OriginSecurityPolicy.isAllowedOtaUrl("file:///sdcard/app.apk"))
    }

    @Test
    fun decodesEscPosDleEotPrinterStatusesAccurately() {
        // Healthy online printer (bit 3 = 0, cover = 0, paper = 0, errors = 0)
        val ready = EscPosStatusDecoder.decode(0x16, 0x12, 0x12, 0x12)
        assertTrue(ready.online)
        assertEquals("READY", ready.statusSummary)
        assertFalse(ready.paperOut)
        assertFalse(ready.coverOpen)

        // Cover open (n2 bit 2 = 0x04)
        val coverOpen = EscPosStatusDecoder.decode(0x1E, 0x16, 0x12, 0x12)
        assertFalse(coverOpen.online)
        assertTrue(coverOpen.coverOpen)
        assertEquals("COVER_OPEN", coverOpen.statusSummary)

        // Paper out (n4 bits 5 & 6 = 0x60 -> 0x72)
        val paperOut = EscPosStatusDecoder.decode(0x1E, 0x32, 0x12, 0x72)
        assertFalse(paperOut.online)
        assertTrue(paperOut.paperOut)
        assertEquals("PAPER_OUT", paperOut.statusSummary)

        // Paper near-end (n4 bits 2 & 3 = 0x0C -> 0x1E)
        val nearEnd = EscPosStatusDecoder.decode(0x16, 0x12, 0x12, 0x1E)
        assertTrue(nearEnd.online)
        assertTrue(nearEnd.paperNearEnd)
        assertEquals("PAPER_NEAR_END", nearEnd.statusSummary)

        // Epson TM-L90 Taken Sensor waiting (offline bit set, no cover/paper/hardware error)
        val taken = EscPosStatusDecoder.decode(0x1E, 0x12, 0x12, 0x12)
        assertTrue(taken.takenSensorWaiting)
        assertEquals("TAKEN_SENSOR_WAITING", taken.statusSummary)

        // Auto-cutter error (n3 bit 3 = 0x08 -> 0x1A)
        val cutter = EscPosStatusDecoder.decode(0x1E, 0x52, 0x1A, 0x12)
        assertTrue(cutter.cutterError)
        assertEquals("CUTTER_ERROR", cutter.statusSummary)

        // Expanded POS presets: Caja 1..7 + Drive-Thru 1..2
        assertEquals(9, TerminalPrefs.POS_STATION_PRESETS.size)
        assertTrue(TerminalPrefs.POS_STATION_PRESETS.any { it.first == "caja_7" })
        assertTrue(TerminalPrefs.POS_STATION_PRESETS.any { it.first == "drive_thru_2" })
    }

    @Test
    fun evaluatesSurpriseLoaderKeyframesMatchingOfficialCss() {
        // Exact v1.3.3 timing constants matching app/globals.css
        assertEquals(1400L, SurpriseLoaderMath.CORE_CYCLE_MS)
        assertEquals(0.5f, SurpriseLoaderMath.YA_ESTA_PHASE_OFFSET, 1e-4f)
        assertEquals(3000L, SurpriseLoaderMath.ORBIT_CYCLE_MS)

        // Symmetric ease-in-out boundaries & midpoint
        assertEquals(0f, SurpriseLoaderMath.easeInOut(0f), 1e-4f)
        assertEquals(0.5f, SurpriseLoaderMath.easeInOut(0.5f), 1e-3f)
        assertEquals(1f, SurpriseLoaderMath.easeInOut(1f), 1e-4f)
        assertTrue(SurpriseLoaderMath.easeInOut(0.25f) < SurpriseLoaderMath.easeInOut(0.75f))

        // Phase 1 (Logo visible 0%..18% at scale 1.10, rotate 0°; hidden 50%..68% at scale 0.75, rotate 12°)
        val logoStart = SurpriseLoaderMath.evaluateLogo(0.00f)
        val logoHold = SurpriseLoaderMath.evaluateLogo(0.18f)
        val logoHidden = SurpriseLoaderMath.evaluateLogo(0.59f)
        assertEquals(1.0f, logoStart.alpha, 1e-3f)
        assertEquals(1.10f, logoStart.scale, 1e-3f)
        assertEquals(0.0f, logoStart.rotationDeg, 1e-3f)
        assertEquals(1.0f, logoHold.alpha, 1e-3f)
        assertEquals(1.10f, logoHold.scale, 1e-3f)
        assertEquals(0.0f, logoHidden.alpha, 1e-3f)
        assertEquals(0.75f, logoHidden.scale, 1e-3f)
        assertEquals(12.0f, logoHidden.rotationDeg, 1e-3f)

        // Phase 2 ("Ya está." exact -0.7s / +0.5 phase offset of teg-loader-swap)
        val yaDuringLogo = SurpriseLoaderMath.evaluateYaEsta(0.09f)
        val yaHold = SurpriseLoaderMath.evaluateYaEsta(0.59f)
        assertEquals(0.0f, yaDuringLogo.alpha, 1e-3f)
        assertEquals(0.75f, yaDuringLogo.scale, 1e-3f)
        assertEquals(12.0f, yaDuringLogo.rotationDeg, 1e-3f)
        assertEquals(1.0f, yaHold.alpha, 1e-3f)
        assertEquals(1.10f, yaHold.scale, 1e-3f)
        assertEquals(0.0f, yaHold.rotationDeg, 1e-3f)

        // Frozen preview modes isolate each official phase cleanly
        assertEquals(SurpriseLoaderMath.PhaseMode.LOGO, SurpriseLoaderMath.PhaseMode.parse("logo"))
        assertEquals(SurpriseLoaderMath.PhaseMode.YA_ESTA, SurpriseLoaderMath.PhaseMode.parse("YA_ESTA"))
        assertEquals(SurpriseLoaderMath.PhaseMode.AUTO, SurpriseLoaderMath.PhaseMode.parse(null))

        val frozenLogoT = SurpriseLoaderMath.evaluateFrozenProgress(SurpriseLoaderMath.PhaseMode.LOGO)
        assertEquals(1.0f, SurpriseLoaderMath.evaluateLogo(frozenLogoT).alpha, 1e-3f)
        assertEquals(1.10f, SurpriseLoaderMath.evaluateLogo(frozenLogoT).scale, 1e-3f)
        assertEquals(0.0f, SurpriseLoaderMath.evaluateYaEsta(frozenLogoT).alpha, 1e-3f)

        val frozenYaT = SurpriseLoaderMath.evaluateFrozenProgress(SurpriseLoaderMath.PhaseMode.YA_ESTA)
        assertEquals(0.0f, SurpriseLoaderMath.evaluateLogo(frozenYaT).alpha, 1e-3f)
        assertEquals(1.0f, SurpriseLoaderMath.evaluateYaEsta(frozenYaT).alpha, 1e-3f)
        assertEquals(1.10f, SurpriseLoaderMath.evaluateYaEsta(frozenYaT).scale, 1e-3f)
    }

    @Test
    fun validatesBluetoothMacAddressesAndOemBarBroadcastPairs() {
        assertTrue(HardwareBridge.isValidBluetoothMac("AA:BB:CC:DD:EE:FF"))
        assertTrue(HardwareBridge.isValidBluetoothMac("00:11:22:33:44:55"))
        assertTrue(HardwareBridge.isValidBluetoothMac("a1:b2:c3:d4:e5:f6"))
        assertFalse(HardwareBridge.isValidBluetoothMac("AA-BB-CC-DD-EE-FF"))
        assertFalse(HardwareBridge.isValidBluetoothMac("AA:BB:CC:DD:EE"))
        assertFalse(HardwareBridge.isValidBluetoothMac("GG:BB:CC:DD:EE:FF"))
        assertFalse(HardwareBridge.isValidBluetoothMac(""))
        assertFalse(HardwareBridge.isValidBluetoothMac(null))

        assertEquals(2, GuardianManager.OEM_HIDE_NAV_ACTIONS.size)
        assertEquals(2, GuardianManager.OEM_SHOW_NAV_ACTIONS.size)
        assertTrue(GuardianManager.OEM_HIDE_NAV_ACTIONS.contains("com.youngfeel.hide_nav_bar"))
        assertTrue(GuardianManager.OEM_HIDE_NAV_ACTIONS.contains("com.allwinner.hide_nav_bar"))
        assertTrue(GuardianManager.OEM_SHOW_NAV_ACTIONS.contains("com.youngfeel.show_nav_bar"))
        assertTrue(GuardianManager.OEM_SHOW_NAV_ACTIONS.contains("com.allwinner.show_nav_bar"))
        // Regression lock: YoungFeel YF_031B Android 14 ROM has inverted status-bar broadcast names
        assertEquals("com.youngfeel.show_status_bar", GuardianManager.YOUNGFEEL_HIDE_TOPBAR_ACTION)
        assertEquals("com.youngfeel.hide_status_bar", GuardianManager.YOUNGFEEL_SHOW_TOPBAR_ACTION)
        assertEquals("statusbar_disp_f", GuardianManager.OEM_SETTING_STATUSBAR_DISP)
    }
}
