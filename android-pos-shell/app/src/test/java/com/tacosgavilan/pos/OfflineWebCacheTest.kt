package com.tacosgavilan.pos

import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

class OfflineWebCacheTest {

    private lateinit var tempDir: File

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("gavilan_offline_cache_test").toFile()
    }

    @After
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    @Test
    fun enforcesStrictShouldInterceptAllowlistAndDenylist() {
        val localBase = "http://192.168.0.204:3000"

        // Allowed GET requests on trusted origins
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/terminal?station=caja_1&store=14", "text/html", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/kds?mode=KITCHEN&station=ALL_EXPO&store=14", "text/html", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/cfd?station=caja_1&store=14", "text/html", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/kiosk?station=kiosk_1&store=14", "text/html", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/reports?store=14", "text/html", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos", "text/html", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/_next/static/chunks/app.js", "*/*", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/_next/static/css/app/layout.css?v=123", "text/css", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/_next/image?url=%2Flogo.png&w=256&q=75", "image/webp,*/*", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/logo.png", "image/png", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/logo-icon.png", "image/png", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/ya_esta.png", "image/png", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/manifest.json", "application/json", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/favicon.ico", "image/x-icon", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/fonts/inter.woff2", "*/*", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "$localBase/api/gavilan-pos/register-catalog?store=14", "application/json", localBase))
        assertTrue(OfflineWebCache.shouldIntercept("GET", "https://tacosgavilan.vercel.app/gavilan-pos/terminal?station=caja_1&store=14", "text/html", localBase))

        // Blocked non-GET methods
        assertFalse(OfflineWebCache.shouldIntercept("POST", "$localBase/gavilan-pos/terminal", "text/html", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("POST", "$localBase/api/gavilan-pos/register-catalog", "application/json", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("PUT", "$localBase/_next/static/chunks/app.js", "*/*", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("DELETE", "$localBase/gavilan-pos/terminal", "text/html", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("OPTIONS", "$localBase/api/gavilan-pos/register-catalog", "*/*", localBase))

        // Blocked SSE, HMR, RSC prefetches, and live transactional APIs
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/_next/webpack-hmr", "text/event-stream", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/_next/static/webpack/abc.hot-update.json", "*/*", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/terminal", "text/event-stream", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/gavilan-pos/terminal", "text/x-component", localBase))
        assertFalse(
            OfflineWebCache.shouldIntercept(
                method = "GET",
                url = "$localBase/gavilan-pos/terminal",
                acceptHeader = "*/*",
                configuredServerBase = localBase,
                extraHeaders = mapOf("RSC" to "1")
            )
        )
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/api/gavilan-pos/overview?store=14", "application/json", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/api/gavilan-pos/manager-approval", "application/json", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/api/gavilan-pos/kds-sync?store=14", "application/json", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "$localBase/api/remote-control/web-bridge", "application/json", localBase))

        // Blocked untrusted / external / Supabase origins
        assertFalse(OfflineWebCache.shouldIntercept("GET", "https://ywwwdcvgfculqmcfkihq.supabase.co/rest/v1/gavilan_pos_orders", "application/json", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "https://evil.example.com/gavilan-pos/terminal", "text/html", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "http://8.8.8.8/_next/static/chunks/app.js", "*/*", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "about:blank", "text/html", localBase))
        assertFalse(OfflineWebCache.shouldIntercept("GET", "chrome-error://chromewebdata/", "text/html", localBase))
    }

    @Test
    fun writesAtomicallyReadsExactKeyAndFallsBackByPathForAppShells() {
        val cache = OfflineWebCache(
            cacheDir = tempDir,
            maxCacheBytes = 1024L * 1024L,
            logger = { _, _ -> }
        )

        val terminalUrl = "http://192.168.0.204:3000/gavilan-pos/terminal?station=caja_1&store=14"
        val reorderedQueryUrl = "http://192.168.0.204:3000/gavilan-pos/terminal?store=14&station=caja_1"
        val differentQueryUrl = "http://192.168.0.204:3000/gavilan-pos/terminal?station=caja_2&store=14"
        val htmlBytes = "<!doctype html><html><body>Tacos Gavilan POS</body></html>".toByteArray(Charsets.UTF_8)

        cache.writeEntry(terminalUrl, htmlBytes, "text/html", "utf-8", nowMs = 1_000_000L)

        // Exact key matches even when query params are in different order
        val exactHit = cache.readExact(reorderedQueryUrl)
        assertNotNull(exactHit)
        assertArrayEquals(htmlBytes, exactHit!!.bytes)
        assertEquals("text/html", exactHit.mimeType)
        assertEquals("utf-8", exactHit.encoding)
        assertFalse(exactHit.usedPathFallback)

        // Path-only fallback hits HTML app shell when query string differs
        assertNull(cache.readExact(differentQueryUrl))
        val fallbackHit = cache.readWithFallback(differentQueryUrl)
        assertNotNull(fallbackHit)
        assertArrayEquals(htmlBytes, fallbackHit!!.bytes)
        assertTrue(fallbackHit.usedPathFallback)

        // Overwrite atomically updates payload with zero leftover .tmp files
        val updatedBytes = "<!doctype html><html><body>Updated v2</body></html>".toByteArray(Charsets.UTF_8)
        cache.writeEntry(terminalUrl, updatedBytes, "text/html", "utf-8", nowMs = 1_005_000L)
        val afterUpdate = cache.readWithFallback(differentQueryUrl)
        assertNotNull(afterUpdate)
        assertArrayEquals(updatedBytes, afterUpdate!!.bytes)
        val leftoverTmp = tempDir.listFiles { f -> f.name.endsWith(".tmp") } ?: emptyArray()
        assertEquals(0, leftoverTmp.size)
    }

    @Test
    fun prunesOldestFilesByLruAndClearsAllCleanly() {
        val cache = OfflineWebCache(
            cacheDir = tempDir,
            maxCacheBytes = 250L,
            logger = { _, _ -> }
        )

        val url1 = "http://192.168.0.204:3000/_next/static/chunks/old.js"
        val url2 = "http://192.168.0.204:3000/_next/static/chunks/mid.js"
        val url3 = "http://192.168.0.204:3000/_next/static/chunks/new.js"

        cache.writeEntry(url1, ByteArray(100) { 1 }, "application/javascript", "utf-8", nowMs = 1_000L)
        cache.writeEntry(url2, ByteArray(100) { 2 }, "application/javascript", "utf-8", nowMs = 2_000L)
        cache.writeEntry(url3, ByteArray(100) { 3 }, "application/javascript", "utf-8", nowMs = 3_000L)

        // Total written = 300 > max 250 -> oldest (url1) MUST be pruned; url2 + url3 (200 bytes) remain
        val stats = cache.getStats()
        assertEquals(2, stats.fileCount)
        assertEquals(200L, stats.totalBytes)
        assertNull(cache.readExact(url1))
        assertNotNull(cache.readExact(url2))
        assertNotNull(cache.readExact(url3))

        // clearAll removes everything cleanly
        cache.clearAll()
        val afterClear = cache.getStats()
        assertEquals(0, afterClear.fileCount)
        assertEquals(0L, afterClear.totalBytes)
        assertNull(cache.readExact(url2))
        assertNull(cache.readExact(url3))
    }

    @Test
    fun parsesContentTypeAndInfersMimeTypesAccurately() {
        val html = OfflineWebCache.parseContentType("text/html; charset=UTF-8", "http://192.168.0.204:3000/gavilan-pos/terminal")
        assertEquals("text/html", html.first)
        assertEquals("UTF-8", html.second)

        val png = OfflineWebCache.parseContentType("image/png", "http://192.168.0.204:3000/logo.png")
        assertEquals("image/png", png.first)
        assertNull(png.second)

        val jsFallback = OfflineWebCache.parseContentType(null, "http://192.168.0.204:3000/_next/static/chunks/main.js")
        assertEquals("application/javascript", jsFallback.first)
        assertEquals("utf-8", jsFallback.second)

        val woff2 = OfflineWebCache.parseContentType(null, "http://192.168.0.204:3000/_next/static/media/font.woff2")
        assertEquals("font/woff2", woff2.first)
        assertNull(woff2.second)
    }
}
