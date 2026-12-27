package com.universalbrowser.app

import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class AndroidDownloadBridge(
    private val context: Context,
    private val webView: WebView
) {
    private val downloadManager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val activeNativeIds = ConcurrentHashMap.newKeySet<Long>()
    private val nativeToDmIds = ConcurrentHashMap<String, Long>()
    private val dmToNativeIds = ConcurrentHashMap<Long, String>()
    private val localFileUris = ConcurrentHashMap<String, Pair<Uri, String>>()
    private val pendingChunkedFiles = ConcurrentHashMap<String, Pair<String, File>>()
    private var pollingScheduled = false

    @JavascriptInterface
    fun getPlatformInfo(): String {
        return "Android ${Build.VERSION.RELEASE} Native DownloadManager"
    }

    @JavascriptInterface
    fun beginChunkedFileSave(filename: String, mimeType: String): String {
        val ext = if (filename.trim().lowercase().endsWith(".svga")) "svga" else "bin"
        val safeName = SecurityUtils.sanitizeFilename(filename.ifBlank { "animation.svga" }, ext)
        val transferId = "chunk_${System.currentTimeMillis()}_${(100..999).random()}"
        val tmpDir = File(context.cacheDir, "chunked_saves").apply { if (!exists()) mkdirs() }
        val tmpFile = File(tmpDir, "$transferId.tmp")
        if (tmpFile.exists()) tmpFile.delete()
        pendingChunkedFiles[transferId] = safeName to tmpFile
        return transferId
    }

    @JavascriptInterface
    fun appendFileChunk(transferId: String, base64Chunk: String): Boolean {
        val entry = pendingChunkedFiles[transferId] ?: return false
        return try {
            val chunkBytes = android.util.Base64.decode(base64Chunk, android.util.Base64.DEFAULT)
            FileOutputStream(entry.second, true).use { it.write(chunkBytes) }
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun finishChunkedFileSave(transferId: String, mimeType: String): Boolean {
        val entry = pendingChunkedFiles.remove(transferId) ?: return false
        val (safeName, tmpFile) = entry
        ioExecutor.execute {
            try {
                if (!tmpFile.exists() || tmpFile.length() == 0L) {
                    emitDownloadError(transferId, "Generated SVGA file payload was empty.")
                    return@execute
                }
                val bytes = tmpFile.readBytes()
                val effectiveMime = if (safeName.lowercase().endsWith(".svga") || mimeType.contains("svga")) {
                    "application/octet-stream"
                } else {
                    mimeType.ifBlank { "application/octet-stream" }
                }
                saveBytesToDownloads(transferId, safeName, effectiveMime, bytes)
            } catch (e: Exception) {
                emitDownloadError(transferId, e.message ?: "Failed to finalize SVGA file save.")
            } finally {
                try {
                    tmpFile.delete()
                } catch (_: Exception) {
                }
            }
        }
        return true
    }

    @JavascriptInterface
    fun downloadFile(url: String, filename: String, mimeType: String): String {
        return downloadFileWithHeaders(url, filename, mimeType, "")
    }

    @JavascriptInterface
    fun downloadFileWithHeaders(
        url: String,
        filename: String,
        mimeType: String,
        headersJson: String
    ): String {
        val trimmedUrl = url.trim()

        // Support inline SVG XML, raster, and generated SVGA 2.0 data URLs
        if (trimmedUrl.startsWith("data:image/", ignoreCase = true) ||
            trimmedUrl.startsWith("data:application/x-svga", ignoreCase = true) ||
            trimmedUrl.startsWith("data:application/vnd.svga", ignoreCase = true) ||
            (trimmedUrl.startsWith("data:application/octet-stream", ignoreCase = true) &&
                filename.trim().lowercase().endsWith(".svga"))
        ) {
            val mimePart = trimmedUrl.substringAfter("data:").substringBefore(';').substringBefore(',').trim().lowercase()
            val inferredExt = when {
                mimePart == "application/x-svga" || mimePart == "application/vnd.svga" || filename.trim().lowercase().endsWith(".svga") -> "svga"
                mimePart == "image/svg+xml" -> "svg"
                mimePart == "image/webp" -> "webp"
                mimePart == "image/gif" -> "gif"
                mimePart == "image/jpeg" || mimePart == "image/jpg" -> "jpg"
                mimePart == "image/apng" -> "apng"
                else -> "png"
            }
            val safeDataName = SecurityUtils.sanitizeFilename(
                filename.ifBlank { "media.$inferredExt" },
                inferredExt
            )
            val nativeId = "data_${System.currentTimeMillis()}_${(100..999).random()}"
            ioExecutor.execute {
                saveDataUrlToDownloads(nativeId, safeDataName, mimePart, trimmedUrl)
            }
            return nativeId
        }

        val urlBase = trimmedUrl.substringBefore('?').substringBefore('#').substringAfterLast('/')
        val (safeName, resolvedExt, resolvedMime) = SecurityUtils.resolvePreservedFilename(
            filename.ifBlank { "download" },
            null,
            urlBase,
            mimeType
        )
        if (!SecurityUtils.isAllowedDownloadContentType(resolvedMime, resolvedExt)) {
            throw IllegalArgumentException("Executable file types are blocked for security.")
        }

        // Handle built-in offline sample assets locally into Downloads folder
        val samplePrefix = "https://appassets.androidplatform.net/api/sample/"
        if (trimmedUrl.startsWith(samplePrefix) || trimmedUrl.startsWith("/api/sample/")) {
            val assetName = trimmedUrl.removePrefix(samplePrefix).removePrefix("/api/sample/").substringBefore('?')
            val sample = SampleAssets.getAsset(context, assetName)
                ?: throw IllegalArgumentException("Sample asset not found.")
            val nativeId = "sample_${System.currentTimeMillis()}"
            ioExecutor.execute {
                saveBytesToDownloads(nativeId, sample.filename, sample.mimeType, sample.bytes)
            }
            return nativeId
        }

        // Strict public HTTP/HTTPS validation before background preflight & DownloadManager enqueue
        val check = SecurityUtils.validatePublicUrl(trimmedUrl)
        if (!check.ok && check.statusCode == 400) {
            throw IllegalArgumentException(check.reason ?: "Only valid http and https downloads are permitted.")
        }

        val parsedHeaders = parseExtraHeaders(headersJson)
        val nativeId = "dm_${System.currentTimeMillis()}_${(100..999).random()}"
        ioExecutor.execute {
            preflightAndEnqueue(nativeId, trimmedUrl, safeName, resolvedMime, parsedHeaders)
        }
        return nativeId
    }

    private fun parseExtraHeaders(headersJson: String): MutableMap<String, String> {
        val map = LinkedHashMap<String, String>()
        if (headersJson.isBlank()) return map
        try {
            val obj = JSONObject(headersJson)
            val keys = obj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val v = obj.optString(k)
                if (k.isNotBlank() && v.isNotBlank() &&
                    (k.equals("Referer", true) ||
                        k.equals("User-Agent", true) ||
                        k.equals("Cookie", true))
                ) {
                    map[k] = v
                }
            }
        } catch (_: Exception) {
            // Ignore invalid optional headers JSON
        }
        return map
    }

    private fun saveDataUrlToDownloads(nativeId: String, filename: String, mimeType: String, dataUrl: String) {
        try {
            val commaIdx = dataUrl.indexOf(',')
            if (commaIdx < 0) {
                emitDownloadError(nativeId, "Invalid image data payload.")
                return
            }
            val meta = dataUrl.substring(0, commaIdx).lowercase()
            val rawPayload = dataUrl.substring(commaIdx + 1)
            val bytes = if (meta.contains(";base64")) {
                android.util.Base64.decode(rawPayload, android.util.Base64.DEFAULT)
            } else {
                URLDecoder.decode(rawPayload, "UTF-8").toByteArray(Charsets.UTF_8)
            }
            val effectiveMime = when {
                mimeType.startsWith("image/") -> mimeType
                else -> "application/octet-stream"
            }
            saveBytesToDownloads(nativeId, filename, effectiveMime, bytes)
        } catch (e: Exception) {
            emitDownloadError(nativeId, e.message ?: "Failed to save file data.")
        }
    }

    private fun preflightAndEnqueue(
        nativeId: String,
        url: String,
        initialFilename: String,
        initialMime: String,
        callerHeaders: Map<String, String>
    ) {
        try {
            val acceptHeader = "*/*"
            val extraHeaders = LinkedHashMap<String, String>()
            val webCookie = try {
                CookieManager.getInstance().getCookie(url)
            } catch (_: Exception) {
                null
            }
            val effectiveCookie = callerHeaders["Cookie"]?.takeIf { it.isNotBlank() } ?: webCookie
            if (!effectiveCookie.isNullOrBlank()) {
                extraHeaders["Cookie"] = effectiveCookie
            }
            callerHeaders["Referer"]?.takeIf { it.isNotBlank() }?.let { extraHeaders["Referer"] = it }
            val userAgent = callerHeaders["User-Agent"]?.takeIf { it.isNotBlank() }
                ?: "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
            extraHeaders["User-Agent"] = userAgent

            // First check if a verified full-HD original master URL exists for known CDN thumbnail patterns
            val targetUrl = upgradeToBestHdCandidate(url, extraHeaders)

            val safe = SecurityUtils.openSafeConnectionWithRedirects(
                targetUrl,
                acceptHeader = acceptHeader,
                timeoutMs = 15000,
                extraHeaders = extraHeaders
            )
            val conn = safe.connection
            if (safe.statusCode in listOf(401, 403, 407, 451)) {
                conn.disconnect()
                emitDownloadError(
                    nativeId,
                    "Resource is access-restricted or requires authentication (HTTP ${safe.statusCode})."
                )
                return
            }
            if (safe.statusCode !in 200..299) {
                conn.disconnect()
                emitDownloadError(nativeId, "Remote server returned HTTP ${safe.statusCode}.")
                return
            }

            val upstreamMime = (conn.contentType ?: "application/octet-stream").substringBefore(';').trim().lowercase()
            val cdName = SecurityUtils.parseContentDispositionFilename(conn.getHeaderField("Content-Disposition"))
            val urlBase = safe.finalUrl.substringBefore('?').substringBefore('#').substringAfterLast('/').ifEmpty { "download" }
            val urlExt = urlBase.substringAfterLast('.', "").lowercase()
            val head = LocalApiHandler.readUpToBytes(conn.inputStream, 64 * 1024)
            conn.disconnect()

            val analysis = LocalApiHandler.analyzeMediaBytes(head, upstreamMime, urlExt)
            val verifiedMime = analysis.detectedMimeType ?: upstreamMime
            val signatureVerified = analysis.detectedMimeType != null
            val (finalName, finalExt, effectiveMime) = SecurityUtils.resolvePreservedFilename(
                initialFilename,
                cdName,
                urlBase,
                verifiedMime,
                signatureVerified
            )

            if (!SecurityUtils.isAllowedDownloadContentType(effectiveMime, finalExt)) {
                emitDownloadError(nativeId, "Executable file types are blocked for security.")
                return
            }

            // Re-read cookies for the final redirected URL if different
            val finalCookie = try {
                CookieManager.getInstance().getCookie(safe.finalUrl)?.takeIf { it.isNotBlank() } ?: effectiveCookie
            } catch (_: Exception) {
                effectiveCookie
            }

            val request = DownloadManager.Request(Uri.parse(safe.finalUrl)).apply {
                setTitle(finalName)
                setDescription("Live Digital BD")
                addRequestHeader("Accept", acceptHeader)
                addRequestHeader("User-Agent", userAgent)
                if (!finalCookie.isNullOrBlank()) {
                    addRequestHeader("Cookie", finalCookie)
                }
                callerHeaders["Referer"]?.takeIf { it.isNotBlank() }?.let {
                    addRequestHeader("Referer", it)
                }
                if (effectiveMime.isNotBlank() &&
                    effectiveMime != "application/octet-stream" &&
                    effectiveMime != "application/x-svga" &&
                    effectiveMime != "application/vnd.svga"
                ) {
                    setMimeType(effectiveMime)
                }
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, finalName)
                setAllowedOverMetered(true)
                setAllowedOverRoaming(true)
            }

            val dmId = downloadManager.enqueue(request)
            nativeToDmIds[nativeId] = dmId
            dmToNativeIds[dmId] = nativeId
            activeNativeIds.add(dmId)
            schedulePolling()
        } catch (e: Exception) {
            emitDownloadError(nativeId, e.message ?: "Failed to verify or start download.")
        }
    }

    private fun emitDownloadError(nativeId: String, message: String) {
        val payload = JSONObject()
            .put("downloadId", nativeId)
            .put("message", message)
        dispatchJs("window.onAndroidDownloadError && window.onAndroidDownloadError($payload);")
    }

    @JavascriptInterface
    fun cancelDownload(downloadId: String): Boolean {
        val dmId = nativeToDmIds.remove(downloadId) ?: downloadId.toLongOrNull() ?: return false
        dmToNativeIds.remove(dmId)
        activeNativeIds.remove(dmId)
        return downloadManager.remove(dmId) > 0
    }

    @JavascriptInterface
    fun openDownloadedFile(downloadId: String): Boolean {
        localFileUris[downloadId]?.let { (uri, mime) ->
            return launchViewIntent(uri, mime)
        }

        val dmId = nativeToDmIds[downloadId] ?: downloadId.toLongOrNull() ?: return false
        val uri = downloadManager.getUriForDownloadedFile(dmId) ?: return false
        val mime = downloadManager.getMimeTypeForDownloadedFile(dmId) ?: "*/*"
        return launchViewIntent(uri, mime)
    }

    fun destroy() {
        pollingScheduled = false
        activeNativeIds.clear()
        mainHandler.removeCallbacksAndMessages(null)
        ioExecutor.shutdownNow()
    }

    private fun launchViewIntent(uri: Uri, mimeType: String): Boolean {
        return try {
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mimeType)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun saveBytesToDownloads(nativeId: String, filename: String, mimeType: String, bytes: ByteArray) {
        try {
            val safeStoreMime = if (
                filename.lowercase().endsWith(".svga") ||
                mimeType == "application/x-svga" ||
                mimeType == "application/vnd.svga"
            ) {
                "application/octet-stream"
            } else {
                mimeType.ifBlank { "application/octet-stream" }
            }

            val savedUri: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, filename)
                    put(MediaStore.Downloads.MIME_TYPE, safeStoreMime)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val resolver = context.contentResolver
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    resolver.openOutputStream(uri)?.use { it.write(bytes) }
                    val doneValues = ContentValues().apply {
                        put(MediaStore.Downloads.IS_PENDING, 0)
                    }
                    resolver.update(uri, doneValues, null, null)
                }
                uri
            } else {
                @Suppress("DEPRECATION")
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                if (!dir.exists()) dir.mkdirs()
                val file = File(dir, filename)
                FileOutputStream(file).use { it.write(bytes) }
                Uri.fromFile(file)
            }

            if (savedUri != null) {
                localFileUris[nativeId] = savedUri to safeStoreMime
                val payload = JSONObject()
                    .put("downloadId", nativeId)
                    .put("totalBytes", bytes.size)
                dispatchJs("window.onAndroidDownloadComplete && window.onAndroidDownloadComplete($payload);")
            } else {
                emitDownloadError(nativeId, "Unable to write file to Downloads.")
            }
        } catch (e: Exception) {
            emitDownloadError(nativeId, e.message ?: "Failed to save file to Downloads.")
        }
    }

    private fun schedulePolling() {
        mainHandler.post {
            if (!pollingScheduled && activeNativeIds.isNotEmpty()) {
                pollingScheduled = true
                mainHandler.postDelayed(pollRunnable, 500)
            }
        }
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (activeNativeIds.isEmpty()) {
                pollingScheduled = false
                return
            }

            val ids = activeNativeIds.toLongArray()
            val query = DownloadManager.Query().setFilterById(*ids)
            downloadManager.query(query)?.use { cursor ->
                val idIdx = cursor.getColumnIndex(DownloadManager.COLUMN_ID)
                val statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS)
                val bytesIdx = cursor.getColumnIndex(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)
                val totalIdx = cursor.getColumnIndex(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)
                val reasonIdx = cursor.getColumnIndex(DownloadManager.COLUMN_REASON)

                while (cursor.moveToNext()) {
                    val id = cursor.getLong(idIdx)
                    val callbackId = dmToNativeIds[id] ?: id.toString()
                    val status = cursor.getInt(statusIdx)
                    val downloaded = cursor.getLong(bytesIdx).coerceAtLeast(0L)
                    val total = cursor.getLong(totalIdx)
                    val progress = if (total > 0) ((downloaded * 100) / total).toInt().coerceIn(0, 100) else 0

                    when (status) {
                        DownloadManager.STATUS_RUNNING, DownloadManager.STATUS_PENDING, DownloadManager.STATUS_PAUSED -> {
                            val payload = JSONObject()
                                .put("downloadId", callbackId)
                                .put("downloadedBytes", downloaded)
                                .apply { if (total > 0) put("totalBytes", total) }
                                .put("progress", progress)
                            dispatchJs("window.onAndroidDownloadProgress && window.onAndroidDownloadProgress($payload);")
                        }
                        DownloadManager.STATUS_SUCCESSFUL -> {
                            activeNativeIds.remove(id)
                            val payload = JSONObject()
                                .put("downloadId", callbackId)
                                .apply { if (total > 0) put("totalBytes", total) }
                            dispatchJs("window.onAndroidDownloadComplete && window.onAndroidDownloadComplete($payload);")
                        }
                        DownloadManager.STATUS_FAILED -> {
                            activeNativeIds.remove(id)
                            dmToNativeIds.remove(id)
                            val reason = cursor.getInt(reasonIdx)
                            emitDownloadError(callbackId, "Android DownloadManager failed (code $reason).")
                        }
                    }
                }
            }

            if (activeNativeIds.isNotEmpty()) {
                mainHandler.postDelayed(this, 600)
            } else {
                pollingScheduled = false
            }
        }
    }

    private fun getHdCandidateUrls(rawUrl: String): List<String> {
        val parsed = try {
            Uri.parse(rawUrl)
        } catch (_: Exception) {
            return emptyList()
        }
        val scheme = parsed.scheme?.lowercase() ?: return emptyList()
        if (scheme != "http" && scheme != "https") return emptyList()
        val host = parsed.host?.lowercase() ?: return emptyList()
        val pathname = parsed.path ?: ""

        val candidates = ArrayList<String>()
        val seen = HashSet<String>().apply { add(rawUrl) }
        fun addCandidate(candidate: String?) {
            val trimmed = candidate?.trim().orEmpty()
            if (trimmed.isEmpty() || trimmed == rawUrl || seen.contains(trimmed)) return
            val cUri = try { Uri.parse(trimmed) } catch (_: Exception) { return }
            val cScheme = cUri.scheme?.lowercase() ?: return
            if (cScheme != "http" && cScheme != "https") return
            seen.add(trimmed)
            candidates.add(trimmed)
        }

        // Special case: animated frame preview videos (e.g. svgahub.com/media/previews/<hash>_play.mp4 -> <hash>.webp)
        val isFramePreviewVideoHost = host.contains("svgahub.com") || pathname.contains("/media/previews/")
        if (isFramePreviewVideoHost && Regex("\\.(?:mp4|webm|mov|m4v)$", RegexOption.IGNORE_CASE).containsMatchIn(pathname)) {
            val vidStem = pathname.replace(Regex("\\.(?:mp4|webm|mov|m4v)$", RegexOption.IGNORE_CASE), "")
            val cleanStem = vidStem.replace(Regex("_(?:play|preview|anim|animated|video|loop|clip|demo|hd|sd|poster|card|sample|mobile)$", RegexOption.IGNORE_CASE), "")
            for (s in listOf(cleanStem, vidStem).distinct()) {
                val base = parsed.buildUpon().clearQuery()
                addCandidate(base.path("$s.webp").build().toString())
                addCandidate(base.path("${s}_card.webp").build().toString())
                addCandidate(base.path("$s.gif").build().toString())
                addCandidate(base.path("$s.apng").build().toString())
            }
            return candidates
        }

        // Never rewrite normal video, audio, SVGA, archive, or document URLs
        if (Regex("\\.(?:mp4|webm|mov|ogv|m4v|mkv|avi|3gp|mp3|wav|ogg|m4a|flac|aac|weba|svga|zip|gz|tar|rar|7z|pdf|docx?|xlsx?|pptx?|csv|json|txt)$", RegexOption.IGNORE_CASE).containsMatchIn(pathname)) {
            return emptyList()
        }

        fun rebuildWith(uri: Uri, newPath: String? = null, clearQuery: Boolean = false, stripParams: Set<String> = emptySet(), setParams: Map<String, String> = emptyMap()): String {
            val b = uri.buildUpon()
            if (newPath != null) b.path(newPath)
            if (clearQuery) {
                b.clearQuery()
            } else if (stripParams.isNotEmpty() || setParams.isNotEmpty()) {
                b.clearQuery()
                for (name in uri.queryParameterNames) {
                    if (stripParams.contains(name) || setParams.containsKey(name)) continue
                    for (value in uri.getQueryParameters(name)) {
                        b.appendQueryParameter(name, value)
                    }
                }
                for ((k, v) in setParams) {
                    b.appendQueryParameter(k, v)
                }
            }
            return b.build().toString()
        }

        // 0. Animated frame preview posters (e.g. SVGAHub <hash>_poster.webp -> <hash>.webp / <hash>_card.webp)
        val posterMatch = Regex("^(.+?)_poster\\.(webp|gif|apng|png|jpe?g)$", RegexOption.IGNORE_CASE).find(pathname)
        if (posterMatch != null) {
            val stem = posterMatch.groupValues[1]
            val ext = posterMatch.groupValues[2]
            addCandidate(rebuildWith(parsed, newPath = "$stem.$ext"))
            if (!ext.equals("webp", true)) addCandidate(rebuildWith(parsed, newPath = "$stem.webp"))
            addCandidate(rebuildWith(parsed, newPath = "${stem}_card.webp"))
            if (!ext.equals("gif", true)) addCandidate(rebuildWith(parsed, newPath = "$stem.gif"))
        } else {
            val cardMatch = Regex("^(.+?)_card\\.(webp|gif|apng|png)$", RegexOption.IGNORE_CASE).find(pathname)
            if (cardMatch != null) {
                val stem = cardMatch.groupValues[1]
                val ext = cardMatch.groupValues[2]
                addCandidate(rebuildWith(parsed, newPath = "$stem.$ext"))
                if (!ext.equals("webp", true)) addCandidate(rebuildWith(parsed, newPath = "$stem.webp"))
            }
        }

        // 1. Next.js /_next/image?url=... unwrap
        if (pathname.contains("/_next/image")) {
            val inner = parsed.getQueryParameter("url")
            if (!inner.isNullOrBlank()) {
                val unwrapped = try {
                    if (inner.startsWith("http://", true) || inner.startsWith("https://", true)) {
                        inner
                    } else {
                        val origin = "$scheme://${parsed.encodedAuthority}"
                        if (inner.startsWith("/")) "$origin$inner" else "$origin/$inner"
                    }
                } catch (_: Exception) { null }
                if (!unwrapped.isNullOrBlank()) {
                    addCandidate(unwrapped)
                    for (nested in getHdCandidateUrls(unwrapped)) {
                        addCandidate(nested)
                    }
                }
            }
        }

        // 2. AliExpress / Alibaba / Daraz / Lazada
        if (Regex("(?:^|\\.)(?:alicdn\\.com|lazcdn\\.com|daraz\\.[a-z.]+|drz\\.com|slatic\\.net|aliexpress-media\\.com|tbcdn\\.cn)$", RegexOption.IGNORE_CASE).containsMatchIn(host) ||
            Regex("\\.(?:jpe?g|png|webp)_\\d+x\\d+", RegexOption.IGNORE_CASE).containsMatchIn(pathname)
        ) {
            val stripped = pathname.replace(Regex("(\\.(?:jpe?g|png|webp|gif))_(?:\\d+x\\d+|q\\d+|s\\d+|sum|xz|b)[^/]*$", RegexOption.IGNORE_CASE), "$1")
            if (stripped != pathname) addCandidate(rebuildWith(parsed, newPath = stripped, clearQuery = true))
            val strippedWebpTail = pathname.replace(Regex("_\\.webp$", RegexOption.IGNORE_CASE), "")
            if (strippedWebpTail != pathname) addCandidate(rebuildWith(parsed, newPath = strippedWebpTail))
            val strippedAny = pathname.replace(Regex("_\\d+x\\d+[a-z0-9._-]*(\\.(?:jpe?g|png|webp|gif))$", RegexOption.IGNORE_CASE), "$1")
            if (strippedAny != pathname) addCandidate(rebuildWith(parsed, newPath = strippedAny, clearQuery = true))
        }

        // 3. Amazon
        if (Regex("(?:^|\\.)(?:media-amazon\\.com|images-amazon\\.com|ssl-images-amazon\\.com|images-na\\.ssl-images-amazon\\.com)$", RegexOption.IGNORE_CASE).containsMatchIn(host)) {
            val stripped = pathname.replace(Regex("\\._[A-Za-z0-9_,-]+_\\.(?=(?:jpe?g|png|webp|gif)$)", RegexOption.IGNORE_CASE), ".")
            if (stripped != pathname) addCandidate(rebuildWith(parsed, newPath = stripped))
            val sl1500 = pathname.replace(Regex("\\._[A-Za-z0-9_,-]+_\\.(?=(?:jpe?g|png|webp|gif)$)", RegexOption.IGNORE_CASE), "._SL1500_.")
            if (sl1500 != pathname && sl1500 != stripped) addCandidate(rebuildWith(parsed, newPath = sl1500))
        }

        // 4. Shopify
        if (Regex("(?:^|\\.)(?:shopify\\.com|shopifycdn\\.com)$", RegexOption.IGNORE_CASE).containsMatchIn(host) || pathname.contains("/cdn/shop/")) {
            val strippedPath = pathname.replace(
                Regex("_(?:pico|icon|thumb|small|compact|medium|large|grande|master|\\d*x\\d*)(?:@2x|@3x)?(?:_crop_(?:center|top|bottom|left|right))?(\\.(?:jpe?g|png|webp|gif|avif))$", RegexOption.IGNORE_CASE),
                "$1"
            )
            val shopifyParams = setOf("width", "height", "crop", "pad_color", "v_w")
            val hasParams = parsed.queryParameterNames.any { shopifyParams.contains(it) }
            if (strippedPath != pathname || hasParams) {
                addCandidate(rebuildWith(parsed, newPath = strippedPath, stripParams = shopifyParams))
            }
        }

        // 5. Cloudinary
        if (host.contains("cloudinary.com") || pathname.contains("/image/upload/")) {
            val m = Regex("^(.*\\/image\\/upload\\/)([^/]+(?:,[^/]+)*\\/)((?:v\\d+\\/)?.+)$", RegexOption.IGNORE_CASE).find(pathname)
            if (m != null) {
                val (prefix, transformSeg, tail) = m.destructured
                val looksLikeTransform =
                    Regex("(?:^|,)(?:w|h|c|q|f|dpr|e|ar|g|fl|r|bo|b|z|t)_", RegexOption.IGNORE_CASE).containsMatchIn(transformSeg) &&
                    !Regex("^v\\d+/$", RegexOption.IGNORE_CASE).matches(transformSeg)
                if (looksLikeTransform) addCandidate(rebuildWith(parsed, newPath = "$prefix$tail"))
            }
        }

        // 6. Google / Blogger
        if (Regex("(?:^|\\.)(?:googleusercontent\\.com|ggpht\\.com|blogspot\\.com|blogger\\.com)$", RegexOption.IGNORE_CASE).containsMatchIn(host)) {
            val eqResized = rawUrl.replace(Regex("=(?:s|w|h)\\d+(?:-[a-z0-9]+)*(?:[?#]|$)", RegexOption.IGNORE_CASE)) { m ->
                val v = m.value
                val tail = if (v.endsWith("?") || v.endsWith("#")) v.last().toString() else ""
                "=s0$tail"
            }
            if (eqResized != rawUrl) addCandidate(eqResized)
            val pathResized = pathname.replace(Regex("/(?:s|w|h)\\d+(?:-[a-z0-9]+)*/", RegexOption.IGNORE_CASE), "/s0/")
            if (pathResized != pathname) addCandidate(rebuildWith(parsed, newPath = pathResized))
        }

        // 7. Twitter / X
        if (host == "pbs.twimg.com" || host.endsWith(".twimg.com")) {
            if (!parsed.getQueryParameter("name").equals("orig", true)) {
                addCandidate(rebuildWith(parsed, setParams = mapOf("name" to "orig")))
            }
        }

        // 8. Wikimedia
        if (host == "upload.wikimedia.org" && pathname.contains("/thumb/")) {
            val m = Regex("^(.*/wikipedia/[^/]+)/thumb/(.+)/[^/]+$", RegexOption.IGNORE_CASE).find(pathname)
            if (m != null) {
                addCandidate(rebuildWith(parsed, newPath = "${m.groupValues[1]}/${m.groupValues[2]}", clearQuery = true))
            }
        }

        // 9. eBay
        if (host.endsWith("ebayimg.com")) {
            val upgraded = pathname.replace(Regex("/s-l\\d+\\.(jpe?g|png|webp)$", RegexOption.IGNORE_CASE), "/s-l1600.$1")
            if (upgraded != pathname) addCandidate(rebuildWith(parsed, newPath = upgraded))
        }

        // 10. Pinterest
        if (host.endsWith("pinimg.com")) {
            val upgraded = pathname.replace(Regex("/\\d+x(?:\\d+)?/", RegexOption.IGNORE_CASE), "/originals/")
            if (upgraded != pathname) addCandidate(rebuildWith(parsed, newPath = upgraded))
        }

        // 11. WordPress / WooCommerce cropped thumbnails
        val wpStripped = pathname.replace(Regex("-\\d{2,4}x\\d{2,4}(\\.(?:jpe?g|png|webp|gif|avif))$", RegexOption.IGNORE_CASE), "$1")
        if (wpStripped != pathname) addCandidate(rebuildWith(parsed, newPath = wpStripped))

        // 12. Generic CDN resize query stripping
        val resizeParams = setOf("w", "width", "h", "height", "sz", "size", "resize", "fit", "crop", "dpr", "maxwidth", "maxheight", "maxw", "maxh", "imwidth", "imheight", "wid", "hei", "sw", "sh")
        val toStrip = HashSet<String>()
        for (p in parsed.queryParameterNames) {
            if (resizeParams.contains(p)) toStrip.add(p)
        }
        val qRaw = parsed.getQueryParameter("q") ?: parsed.getQueryParameter("quality")
        val qVal = qRaw?.toIntOrNull()
        if (qVal != null && qVal in 1..94) {
            toStrip.add("q")
            toStrip.add("quality")
        }
        val autoParam = parsed.getQueryParameter("auto")
        if (autoParam == "format" || autoParam == "compress") {
            toStrip.add("auto")
        }
        val knownCdn = Regex("(?:^|\\.)(?:unsplash\\.com|imgix\\.net|cloudinary\\.com|shopify\\.com|shopifycdn\\.com|wp\\.com|fastly\\.net|akamaihd\\.net|cloudfront\\.net|wixstatic\\.com|ctfassets\\.net|sanity\\.io|storyblok\\.com|contentful\\.com|prismic\\.io|squarespace-cdn\\.com|bigcommerce\\.com|etsystatic\\.com|ebayimg\\.com|flixcart\\.com|alicdn\\.com|lazcdn\\.com|daraz\\.\\w+|slatic\\.net|pinimg\\.com|twimg\\.com|googleusercontent\\.com|ggpht\\.com|blogspot\\.com|fbcdn\\.net|cdninstagram\\.com|scene7\\.com|nike\\.com|adidas\\.com|zara\\.net|hm\\.com)$", RegexOption.IGNORE_CASE).containsMatchIn(host)
        if (toStrip.isNotEmpty() && (knownCdn || Regex("\\.(?:jpe?g|png|webp|gif|avif)$", RegexOption.IGNORE_CASE).containsMatchIn(pathname))) {
            addCandidate(rebuildWith(parsed, stripParams = toStrip))
        }

        // Jetpack i0-i3.wp.com proxy
        if (Regex("^i[0-3]\\.wp\\.com$", RegexOption.IGNORE_CASE).matches(host)) {
            val originPath = pathname.trimStart('/')
            if (originPath.contains(".")) addCandidate("https://$originPath")
        }

        return candidates
    }

    private fun upgradeToBestHdCandidate(rawUrl: String, extraHeaders: Map<String, String>): String {
        val candidates = getHdCandidateUrls(rawUrl)
        if (candidates.isEmpty()) return rawUrl

        val probeHeaders = LinkedHashMap<String, String>(extraHeaders)
        probeHeaders["Range"] = "bytes=0-65535"

        var origSize = -1L
        var origAnimated = false
        var origIsImage = false
        try {
            val origSafe = SecurityUtils.openSafeConnectionWithRedirects(
                rawUrl,
                acceptHeader = "*/*",
                timeoutMs = 8000,
                extraHeaders = probeHeaders
            )
            if (origSafe.statusCode in 200..299 || origSafe.statusCode == 206) {
                val conn = origSafe.connection
                val contentRange = conn.getHeaderField("Content-Range") ?: ""
                val totalFromRange = Regex("/(\\d+)$").find(contentRange)?.groupValues?.getOrNull(1)?.toLongOrNull()
                origSize = totalFromRange ?: conn.contentLengthLong
                val origMime = (conn.contentType ?: "").substringBefore(';').trim().lowercase()
                val origExt = origSafe.finalUrl.substringBefore('?').substringBefore('#').substringAfterLast('.', "").lowercase()
                val head = LocalApiHandler.readUpToBytes(conn.inputStream, 64 * 1024)
                origIsImage = origMime.startsWith("image/")
                origAnimated = origIsImage && LocalApiHandler.analyzeMediaBytes(head, origMime, origExt).isAnimated
            }
            origSafe.connection.disconnect()
        } catch (_: Exception) {
            // Keep origSize = -1L and safely probe candidates below
        }

        var bestUrl = rawUrl
        var bestSize = origSize
        var bestAnimated = origAnimated
        var bestIsImage = origIsImage

        for (cand in candidates.take(5)) {
            try {
                val candSafe = SecurityUtils.openSafeConnectionWithRedirects(
                    cand,
                    acceptHeader = "*/*",
                    timeoutMs = 8000,
                    extraHeaders = probeHeaders
                )
                val conn = candSafe.connection
                val code = candSafe.statusCode
                val cMime = (conn.contentType ?: "").substringBefore(';').trim().lowercase()
                val contentRange = conn.getHeaderField("Content-Range") ?: ""
                val totalFromRange = Regex("/(\\d+)$").find(contentRange)?.groupValues?.getOrNull(1)?.toLongOrNull()
                val cLen = totalFromRange ?: conn.contentLengthLong
                val head = if (code in 200..299 || code == 206) {
                    LocalApiHandler.readUpToBytes(conn.inputStream, 64 * 1024)
                } else {
                    ByteArray(0)
                }
                conn.disconnect()

                if ((code !in 200..299 && code != 206) || !cMime.startsWith("image/")) continue

                val cExt = candSafe.finalUrl.substringBefore('?').substringBefore('#').substringAfterLast('.', "").lowercase()
                val cAnimated = LocalApiHandler.analyzeMediaBytes(head, cMime, cExt).isAnimated

                // Animated image ALWAYS beats a static poster OR a frame-preview video (_play.mp4)
                val isBetter = when {
                    cAnimated && (!bestAnimated || !bestIsImage) -> true
                    !cAnimated && bestAnimated && bestIsImage -> false
                    cLen > 0L && bestSize > 0L -> cLen > (bestSize * 1.1).toLong()
                    cLen > 0L && bestSize <= 0L -> true
                    else -> false
                }
                if (isBetter) {
                    bestUrl = candSafe.finalUrl
                    bestSize = cLen
                    bestAnimated = cAnimated
                    bestIsImage = true
                }
            } catch (_: Exception) {
                // Skip unreachable candidates and continue
            }
        }
        return bestUrl
    }

    private fun dispatchJs(script: String) {
        mainHandler.post {
            webView.evaluateJavascript(script, null)
        }
    }
}
