package com.tacosgavilan.pos

import android.content.Context
import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Properties

/**
 * Persistent disk-backed offline WebView asset & app-shell cache for Tacos Gavilan POS / KDS / CFD / Kiosk.
 *
 * Strategy: Network-First with fast timeouts (`3.5s` connect, `8s` read) and instant local disk fallback
 * stored privately inside `File(context.filesDir, "pos_offline_cache")` so cached Next.js HTML shells,
 * static JS/CSS/font bundles, logos, and read-only menu catalog survive cold reboots and power outages.
 *
 * Thread-safe for concurrent Chromium WebView IO threads via unique temp files + atomic moves.
 */
class OfflineWebCache(
    private val cacheDir: File,
    private val maxCacheBytes: Long = DEFAULT_MAX_CACHE_BYTES,
    private val configuredServerBaseProvider: () -> String = { BuildConfig.DEFAULT_LOCAL_BASE },
    private val customOverrideUrlProvider: () -> String = { "" },
    private val logger: (level: String, msg: String) -> Unit = { level, msg ->
        try {
            if (level == "W") Log.w(TAG, msg) else Log.i(TAG, msg)
        } catch (_: Throwable) {
        }
    }
) {
    constructor(
        context: Context,
        configuredServerBaseProvider: () -> String = { BuildConfig.DEFAULT_LOCAL_BASE },
        customOverrideUrlProvider: () -> String = { "" }
    ) : this(
        cacheDir = File(context.applicationContext.filesDir, CACHE_DIR_NAME),
        maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
        configuredServerBaseProvider = configuredServerBaseProvider,
        customOverrideUrlProvider = customOverrideUrlProvider
    )

    data class CacheStats(
        val fileCount: Int,
        val totalBytes: Long,
        val lastCachedAtMs: Long,
        val maxBytes: Long
    )

    data class CachedEntry(
        val bytes: ByteArray,
        val mimeType: String,
        val encoding: String?,
        val url: String,
        val cachedAtMs: Long,
        val usedPathFallback: Boolean = false
    )

    private val pruneLock = Any()

    companion object {
        const val TAG = "OfflineWebCache"
        const val CACHE_DIR_NAME = "pos_offline_cache"
        const val DEFAULT_MAX_CACHE_BYTES = 150L * 1024L * 1024L // 150 MB
        private const val MAX_SINGLE_ENTRY_BYTES = 25L * 1024L * 1024L // 25 MB safety cap
        private const val CONNECT_TIMEOUT_MS = 3_500
        private const val READ_TIMEOUT_MS = 8_000

        private val STATIC_EXTENSIONS = setOf(
            ".js", ".css", ".woff2", ".woff", ".ttf",
            ".png", ".jpg", ".jpeg", ".svg", ".webp", ".ico"
        )

        private val EXACT_BRAND_PATHS = setOf(
            "/logo.png",
            "/logo-icon.png",
            "/ya_esta.png",
            "/favicon.ico"
        )

        private const val REGISTER_CATALOG_PATH = "/api/gavilan-pos/register-catalog"

        fun sha256Hex(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
            return digest.digest(input.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
        }

        /**
         * Determines whether a WebView request should be intercepted and cached on disk.
         * Strictly allowlists trusted-origin `GET` requests for POS/KDS/CFD/Kiosk app shells,
         * Next.js static bundles/assets, brand assets, and the read-only menu catalog endpoint.
         * Never intercepts non-`GET`, SSE streams, HMR, RSC flight prefetches, mutations, live
         * overview/manager-approval/KDS APIs, or external/Supabase origins.
         */
        fun shouldIntercept(
            method: String?,
            url: String?,
            acceptHeader: String? = null,
            configuredServerBase: String = BuildConfig.DEFAULT_LOCAL_BASE,
            customOverrideUrl: String = "",
            extraHeaders: Map<String, String>? = null
        ): Boolean {
            if (!method.equals("GET", ignoreCase = true)) return false
            val cleanUrl = url?.trim().orEmpty()
            if (cleanUrl.isEmpty()) return false

            val acceptLower = acceptHeader?.lowercase().orEmpty()
            if (acceptLower.contains("text/event-stream") || acceptLower.contains("text/x-component")) {
                return false
            }

            if (extraHeaders != null) {
                for ((k, v) in extraHeaders) {
                    if (k.equals("RSC", ignoreCase = true) && v.trim() == "1") return false
                    if (k.equals("Next-Router-Prefetch", ignoreCase = true) && v.trim() == "1") return false
                    if (k.equals("Accept", ignoreCase = true)) {
                        val vLow = v.lowercase()
                        if (vLow.contains("text/event-stream") || vLow.contains("text/x-component")) {
                            return false
                        }
                    }
                }
            }

            if (!OriginSecurityPolicy.isTrustedAppUrl(cleanUrl, configuredServerBase, customOverrideUrl)) {
                return false
            }

            val parsed = try {
                URI(cleanUrl)
            } catch (_: Throwable) {
                return false
            }
            val rawPath = parsed.rawPath?.ifEmpty { "/" } ?: "/"
            val lowerPath = rawPath.lowercase()

            // Explicit denylist (checked first)
            if (lowerPath.startsWith("/_next/webpack-hmr") ||
                lowerPath.contains("webpack-hmr") ||
                lowerPath.contains(".hot-update.")
            ) {
                return false
            }
            if (lowerPath.startsWith("/api/")) {
                return lowerPath == REGISTER_CATALOG_PATH
            }

            // Explicit allowlist
            if (lowerPath == "/gavilan-pos" || lowerPath.startsWith("/gavilan-pos/")) {
                return true
            }
            if (lowerPath.startsWith("/_next/static/") || lowerPath.startsWith("/_next/image")) {
                return true
            }
            if (lowerPath in EXACT_BRAND_PATHS) {
                return true
            }
            if (lowerPath.startsWith("/manifest") && lowerPath.endsWith(".json")) {
                return true
            }
            if (STATIC_EXTENSIONS.any { lowerPath.endsWith(it) }) {
                return true
            }
            return false
        }

        fun normalizeOriginAndPath(rawUrl: String): Triple<String, String, String>? {
            return try {
                val uri = URI(rawUrl.trim())
                val scheme = uri.scheme?.lowercase() ?: return null
                val host = uri.host?.lowercase() ?: return null
                val port = uri.port
                val defaultPort = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
                val origin = if (port > 0 && !defaultPort) "$scheme://$host:$port" else "$scheme://$host"
                val path = uri.rawPath?.ifEmpty { "/" } ?: "/"
                val rawQuery = uri.rawQuery.orEmpty()
                val sortedQuery = if (rawQuery.isEmpty()) {
                    ""
                } else {
                    rawQuery.split("&")
                        .filter { it.isNotEmpty() }
                        .sorted()
                        .joinToString("&")
                }
                Triple(origin, path, sortedQuery)
            } catch (_: Throwable) {
                null
            }
        }

        fun exactCacheKey(rawUrl: String): String {
            val parts = normalizeOriginAndPath(rawUrl) ?: return sha256Hex(rawUrl.trim())
            val canonical = if (parts.third.isEmpty()) {
                "${parts.first}${parts.second}"
            } else {
                "${parts.first}${parts.second}?${parts.third}"
            }
            return sha256Hex(canonical)
        }

        fun pathOnlyCacheKey(rawUrl: String): String {
            val parts = normalizeOriginAndPath(rawUrl) ?: return sha256Hex(rawUrl.trim())
            return sha256Hex("${parts.first}${parts.second}")
        }

        fun isHtmlAppShellPath(rawUrl: String): Boolean {
            val path = normalizeOriginAndPath(rawUrl)?.second?.lowercase().orEmpty()
            return path == "/gavilan-pos" || path.startsWith("/gavilan-pos/")
        }

        fun supportsPathFallback(rawUrl: String): Boolean {
            val path = normalizeOriginAndPath(rawUrl)?.second?.lowercase().orEmpty()
            return path == "/gavilan-pos" ||
                path.startsWith("/gavilan-pos/") ||
                path == REGISTER_CATALOG_PATH
        }

        fun inferMimeType(rawUrl: String): String {
            val path = normalizeOriginAndPath(rawUrl)?.second?.lowercase().orEmpty()
            return when {
                path == REGISTER_CATALOG_PATH || path.endsWith(".json") -> "application/json"
                path.endsWith(".js") -> "application/javascript"
                path.endsWith(".css") -> "text/css"
                path.endsWith(".woff2") -> "font/woff2"
                path.endsWith(".woff") -> "font/woff"
                path.endsWith(".ttf") -> "font/ttf"
                path.endsWith(".png") -> "image/png"
                path.endsWith(".jpg") || path.endsWith(".jpeg") -> "image/jpeg"
                path.endsWith(".svg") -> "image/svg+xml"
                path.endsWith(".webp") -> "image/webp"
                path.endsWith(".ico") -> "image/x-icon"
                else -> "text/html"
            }
        }

        fun parseContentType(rawContentType: String?, rawUrl: String): Pair<String, String?> {
            val cleaned = rawContentType?.trim().orEmpty()
            val mime = cleaned.substringBefore(';').trim().lowercase().ifEmpty { inferMimeType(rawUrl) }
            var charset: String? = null
            if (cleaned.contains(';')) {
                val params = cleaned.substringAfter(';').split(';')
                for (p in params) {
                    val trimmed = p.trim()
                    if (trimmed.lowercase().startsWith("charset=")) {
                        val v = trimmed.substringAfter('=').trim().trim('"')
                        if (v.isNotEmpty()) charset = v
                    }
                }
            }
            if (charset == null && isTextLikeMime(mime)) {
                charset = "utf-8"
            }
            if (!isTextLikeMime(mime)) {
                charset = null
            }
            return Pair(mime, charset)
        }

        private fun isTextLikeMime(mime: String): Boolean {
            return mime.startsWith("text/") ||
                mime.contains("javascript") ||
                mime.contains("json") ||
                mime.contains("xml")
        }
    }

    private fun ensureCacheDir(): File {
        if (!cacheDir.exists()) {
            cacheDir.mkdirs()
        }
        return cacheDir
    }

    private fun atomicWriteBytes(target: File, data: ByteArray) {
        val dir = ensureCacheDir()
        val tmp = File(dir, "${target.name}.${Thread.currentThread().id}.${System.nanoTime()}.tmp")
        try {
            tmp.writeBytes(data)
            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Throwable) {
                try {
                    Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
                } catch (_: Throwable) {
                    if (target.exists()) target.delete()
                    if (!tmp.renameTo(target)) {
                        tmp.copyTo(target, overwrite = true)
                        tmp.delete()
                    }
                }
            }
        } catch (t: Throwable) {
            try {
                if (tmp.exists()) tmp.delete()
            } catch (_: Throwable) {
            }
            throw t
        }
    }

    /**
     * Atomically persists response bytes + metadata to disk and updates path-only fallback pointer
     * for app shell HTML documents & read-only catalog endpoints, then enforces LRU size cap.
     */
    fun writeEntry(
        url: String,
        bytes: ByteArray,
        mimeType: String,
        encoding: String?,
        nowMs: Long = System.currentTimeMillis()
    ) {
        if (bytes.isEmpty() || bytes.size > MAX_SINGLE_ENTRY_BYTES) return
        val dir = ensureCacheDir()
        val key = exactCacheKey(url)
        val binFile = File(dir, "$key.bin")
        val metaFile = File(dir, "$key.meta")

        val props = Properties().apply {
            setProperty("url", url)
            setProperty("mimeType", mimeType)
            if (encoding != null) setProperty("encoding", encoding)
            setProperty("cachedAtMs", nowMs.toString())
            setProperty("sizeBytes", bytes.size.toString())
        }
        val metaBaos = ByteArrayOutputStream()
        props.store(metaBaos, null)

        atomicWriteBytes(binFile, bytes)
        atomicWriteBytes(metaFile, metaBaos.toByteArray())
        try {
            binFile.setLastModified(nowMs)
            metaFile.setLastModified(nowMs)
        } catch (_: Throwable) {
        }

        if (supportsPathFallback(url)) {
            val pathKey = pathOnlyCacheKey(url)
            val refFile = File(dir, "path_$pathKey.ref")
            atomicWriteBytes(refFile, key.toByteArray(Charsets.UTF_8))
            try {
                refFile.setLastModified(nowMs)
            } catch (_: Throwable) {
            }
        }

        pruneIfNeeded()
    }

    private fun readEntryByKey(key: String, usedPathFallback: Boolean): CachedEntry? {
        val dir = cacheDir
        if (!dir.exists()) return null
        val binFile = File(dir, "$key.bin")
        val metaFile = File(dir, "$key.meta")
        if (!binFile.exists() || !metaFile.exists()) return null
        return try {
            val bytes = binFile.readBytes()
            if (bytes.isEmpty()) return null
            val props = Properties()
            metaFile.inputStream().use { props.load(it) }
            val storedUrl = props.getProperty("url", "")
            val mimeType = props.getProperty("mimeType", "").ifBlank { inferMimeType(storedUrl) }
            val encoding = props.getProperty("encoding")?.ifBlank { null }
            val cachedAtMs = props.getProperty("cachedAtMs")?.toLongOrNull() ?: binFile.lastModified()
            CachedEntry(
                bytes = bytes,
                mimeType = mimeType,
                encoding = encoding,
                url = storedUrl,
                cachedAtMs = cachedAtMs,
                usedPathFallback = usedPathFallback
            )
        } catch (_: Throwable) {
            null
        }
    }

    fun readExact(url: String): CachedEntry? {
        return readEntryByKey(exactCacheKey(url), usedPathFallback = false)
    }

    /**
     * Looks up exact URL cache key first; on miss for HTML app shells or register catalog,
     * falls back to the path-only reference (`origin + path`).
     */
    fun readWithFallback(url: String): CachedEntry? {
        readExact(url)?.let { return it }
        if (!supportsPathFallback(url)) return null
        return try {
            val refFile = File(cacheDir, "path_${pathOnlyCacheKey(url)}.ref")
            if (!refFile.exists()) return null
            val targetKey = refFile.readText(Charsets.UTF_8).trim()
            if (targetKey.isEmpty()) return null
            readEntryByKey(targetKey, usedPathFallback = true)
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Oldest-file LRU pruning enforcing `maxCacheBytes`. Deletes matching `.bin` + `.meta` pairs
     * oldest-first (and cleans up orphaned `.ref` pointers).
     */
    fun pruneIfNeeded() {
        synchronized(pruneLock) {
            val dir = cacheDir
            if (!dir.exists()) return
            val binFiles = dir.listFiles { f -> f.isFile && f.name.endsWith(".bin") } ?: return
            var totalBytes = binFiles.sumOf { it.length() }
            if (totalBytes <= maxCacheBytes) return

            val sortedOldest = binFiles.sortedBy { it.lastModified() }
            for (bin in sortedOldest) {
                if (totalBytes <= maxCacheBytes) break
                val size = bin.length()
                val key = bin.name.removeSuffix(".bin")
                try {
                    bin.delete()
                } catch (_: Throwable) {
                }
                try {
                    File(dir, "$key.meta").delete()
                } catch (_: Throwable) {
                }
                totalBytes -= size
            }

            // Clean up any stale .ref files pointing to pruned entries
            val refFiles = dir.listFiles { f -> f.isFile && f.name.endsWith(".ref") } ?: return
            for (ref in refFiles) {
                try {
                    val targetKey = ref.readText(Charsets.UTF_8).trim()
                    if (targetKey.isEmpty() || !File(dir, "$targetKey.bin").exists()) {
                        ref.delete()
                    }
                } catch (_: Throwable) {
                }
            }
        }
    }

    fun getStats(): CacheStats {
        val dir = cacheDir
        if (!dir.exists()) return CacheStats(0, 0L, 0L, maxCacheBytes)
        val binFiles = dir.listFiles { f -> f.isFile && f.name.endsWith(".bin") } ?: emptyArray()
        var totalBytes = 0L
        var lastCachedMs = 0L
        for (f in binFiles) {
            totalBytes += f.length()
            val mod = f.lastModified()
            if (mod > lastCachedMs) lastCachedMs = mod
        }
        return CacheStats(
            fileCount = binFiles.size,
            totalBytes = totalBytes,
            lastCachedAtMs = lastCachedMs,
            maxBytes = maxCacheBytes
        )
    }

    fun clearAll() {
        synchronized(pruneLock) {
            val dir = cacheDir
            if (!dir.exists()) return
            val files = dir.listFiles() ?: return
            for (f in files) {
                try {
                    f.delete()
                } catch (_: Throwable) {
                }
            }
        }
    }

    /**
     * Entry point called from `WebViewClient.shouldInterceptRequest`.
     * Runs on Chromium IO threads — performs Network-First fetch with fast timeout and falls back
     * instantaneously to local disk cache when offline, timed out, HTTP >= 500, or `forceOffline == true`.
     */
    fun intercept(request: WebResourceRequest?, forceOffline: Boolean = false): WebResourceResponse? {
        if (request == null) return null
        val url = request.url?.toString() ?: return null
        val method = request.method
        val reqHeaders = request.requestHeaders ?: emptyMap()
        val accept = reqHeaders.entries.firstOrNull { it.key.equals("Accept", ignoreCase = true) }?.value

        val serverBase = configuredServerBaseProvider()
        val overrideUrl = customOverrideUrlProvider()
        if (!shouldIntercept(method, url, accept, serverBase, overrideUrl, reqHeaders)) {
            return null
        }

        return fetchOrFallback(
            url = url,
            requestHeaders = reqHeaders,
            forceOffline = forceOffline,
            configuredServerBase = serverBase,
            customOverrideUrl = overrideUrl
        )
    }

    private fun buildWebResourceResponse(entry: CachedEntry, cacheState: String): WebResourceResponse {
        val responseHeaders = LinkedHashMap<String, String>()
        responseHeaders["Cache-Control"] = "no-store"
        responseHeaders["X-Gavilan-Offline-Cache"] = cacheState
        if (entry.encoding != null) {
            responseHeaders["Content-Type"] = "${entry.mimeType}; charset=${entry.encoding}"
        } else {
            responseHeaders["Content-Type"] = entry.mimeType
        }
        return WebResourceResponse(
            entry.mimeType,
            entry.encoding,
            200,
            "OK",
            responseHeaders,
            ByteArrayInputStream(entry.bytes)
        )
    }

    private fun serveFromDiskOrNull(url: String, reason: String): WebResourceResponse? {
        val cached = readWithFallback(url)
        if (cached != null) {
            logger(
                "I",
                "OFFLINE_CACHE_HIT $url (${cached.bytes.size} bytes, mime=${cached.mimeType}, fallback=${cached.usedPathFallback}, reason=$reason)"
            )
            return buildWebResourceResponse(cached, "HIT")
        }
        logger("W", "OFFLINE_CACHE_MISS $url (reason=$reason)")
        return null
    }

    private fun fetchOrFallback(
        url: String,
        requestHeaders: Map<String, String>,
        forceOffline: Boolean,
        configuredServerBase: String,
        customOverrideUrl: String
    ): WebResourceResponse? {
        if (forceOffline) {
            return serveFromDiskOrNull(url, "test_force_offline")
        }

        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = true
                useCaches = false
                setRequestProperty("Accept-Encoding", "identity")
            }

            // Forward Accept, User-Agent & Authorization (already restricted to trusted origin)
            val acceptVal = requestHeaders.entries.firstOrNull { it.key.equals("Accept", ignoreCase = true) }?.value
            if (!acceptVal.isNullOrBlank()) {
                connection.setRequestProperty("Accept", acceptVal)
            }
            val uaVal = requestHeaders.entries.firstOrNull { it.key.equals("User-Agent", ignoreCase = true) }?.value
            if (!uaVal.isNullOrBlank()) {
                connection.setRequestProperty("User-Agent", uaVal)
            }
            val authVal = requestHeaders.entries.firstOrNull { it.key.equals("Authorization", ignoreCase = true) }?.value
            if (!authVal.isNullOrBlank()) {
                connection.setRequestProperty("Authorization", authVal)
            }

            // Forward WebView cookies for authenticated endpoints & SSR shells
            try {
                val cookie = CookieManager.getInstance().getCookie(url)
                if (!cookie.isNullOrBlank()) {
                    connection.setRequestProperty("Cookie", cookie)
                }
            } catch (_: Throwable) {
            }

            val code = connection.responseCode
            val finalUrl = connection.url?.toString().orEmpty()
            if (finalUrl.isNotEmpty() && !OriginSecurityPolicy.isTrustedAppUrl(finalUrl, configuredServerBase, customOverrideUrl)) {
                return null
            }

            // Save any Set-Cookie headers back into WebView CookieManager
            try {
                val cm = CookieManager.getInstance()
                val headerFields = connection.headerFields
                for ((headerName, values) in headerFields) {
                    if (headerName != null && headerName.equals("Set-Cookie", ignoreCase = true) && values != null) {
                        for (cookieVal in values) {
                            if (!cookieVal.isNullOrBlank()) {
                                cm.setCookie(url, cookieVal)
                            }
                        }
                    }
                }
            } catch (_: Throwable) {
            }

            if (code in 200..299) {
                val baos = ByteArrayOutputStream()
                var totalRead = 0L
                connection.inputStream.use { inp ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val n = inp.read(buf)
                        if (n <= 0) break
                        totalRead += n
                        if (totalRead > MAX_SINGLE_ENTRY_BYTES) {
                            return null
                        }
                        baos.write(buf, 0, n)
                    }
                }
                val bytes = baos.toByteArray()
                val (mimeType, encoding) = parseContentType(connection.contentType, url)
                val nowMs = System.currentTimeMillis()
                try {
                    writeEntry(url, bytes, mimeType, encoding, nowMs)
                } catch (_: Throwable) {
                }
                logger("I", "LIVE+CACHED $url (${bytes.size} bytes, mime=$mimeType)")
                return buildWebResourceResponse(
                    CachedEntry(bytes, mimeType, encoding, url, nowMs, usedPathFallback = false),
                    "LIVE"
                )
            }

            if (code >= 500) {
                return serveFromDiskOrNull(url, "http_$code")
            }

            // For 3xx/4xx (e.g. 401/404), do NOT overwrite disk cache; return null so Chromium handles normally
            null
        } catch (t: Throwable) {
            serveFromDiskOrNull(url, t.javaClass.simpleName)
        } finally {
            try {
                connection?.disconnect()
            } catch (_: Throwable) {
            }
        }
    }
}
