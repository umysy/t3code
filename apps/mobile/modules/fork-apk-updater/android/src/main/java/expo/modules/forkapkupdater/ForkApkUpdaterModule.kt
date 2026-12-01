package expo.modules.forkapkupdater

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

private const val MAX_REDIRECTS = 6
private const val MAX_RECONNECTS = 25
private const val CONNECT_TIMEOUT_MS = 15_000
private const val READ_TIMEOUT_MS = 10_000
private const val BUFFER_SIZE_BYTES = 32 * 1024
private const val PROGRESS_INTERVAL_MS = 500L
private const val STALL_WARMUP_MS = 3_000L
private const val STALL_WINDOW_MS = 5_000L
private const val STALL_MIN_BYTES_PER_SEC = 64L * 1024L

private class DownloadStalledException(message: String) : IOException(message)
private class DownloadCancelledException : IOException("Download cancelled.")
private class FatalDownloadException(message: String) : IOException(message)

class ForkApkUpdaterModule : Module() {
  private val executor = Executors.newSingleThreadExecutor()
  private val cancelled = AtomicBoolean(false)
  private val activeConnection = AtomicReference<HttpURLConnection?>(null)

  override fun definition() = ModuleDefinition {
    Name("ForkApkUpdater")
    Events("onDownloadProgress")

    AsyncFunction("downloadApk") {
      url: String,
      version: String,
      expectedSizeBytes: Double?,
      expectedSha256: String?,
      promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("E_NO_CONTEXT", "Android context is unavailable.", null)
        return@AsyncFunction
      }

      cancelActive()
      cancelled.set(false)

      executor.execute {
        try {
          val result = performResumableDownload(
            cacheDir = context.cacheDir,
            url = url,
            version = version,
            expectedSizeBytes = expectedSizeBytes?.toLong()?.takeIf { it > 0L },
            expectedSha256 = expectedSha256?.trim()?.lowercase()?.takeIf { it.length == 64 },
          )
          promise.resolve(result)
        } catch (error: DownloadCancelledException) {
          promise.reject("E_CANCELLED", error.message ?: "Download cancelled.", error)
        } catch (error: Exception) {
          promise.reject("E_DOWNLOAD_FAILED", error.message ?: "Could not download APK.", error)
        } finally {
          activeConnection.set(null)
        }
      }
    }

    Function("cancelDownload") {
      cancelActive()
    }

    AsyncFunction("installApk") { filePath: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("Android context is unavailable.")
      val file = File(filePath)
      if (!file.exists() || !file.isFile) {
        throw IllegalStateException("Downloaded APK file was not found.")
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
        val intent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        return@AsyncFunction "needsPermission"
      }
      val authority = "${context.packageName}.fork.updater.fileprovider"
      val contentUri = FileProvider.getUriForFile(context, authority, file)
      val installIntent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(contentUri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(installIntent)
      return@AsyncFunction "started"
    }
  }

  private fun cancelActive() {
    cancelled.set(true)
    activeConnection.getAndSet(null)?.disconnect()
  }

  private fun performResumableDownload(
    cacheDir: File,
    url: String,
    version: String,
    expectedSizeBytes: Long?,
    expectedSha256: String?,
  ): Map<String, Any> {
    val updatesDir = File(cacheDir, "fork-updates")
    if (!updatesDir.exists()) updatesDir.mkdirs()

    val safeVersion = version.replace(Regex("[^0-9A-Za-z._-]"), "_")
    val finalFile = File(updatesDir, "T3-Code-Fork-$safeVersion.apk")
    val partFile = File(updatesDir, "T3-Code-Fork-$safeVersion.apk.part")

    // Remove APKs from older versions so cache stays bounded.
    updatesDir.listFiles()?.forEach { child ->
      if (child != finalFile && child != partFile) {
        child.delete()
      }
    }

    // Reuse an already verified download for this version.
    if (finalFile.exists() && finalFile.isFile) {
      val sizeOk = expectedSizeBytes == null || finalFile.length() == expectedSizeBytes
      val sha = if (sizeOk) computeSha256(finalFile) else null
      val hashOk = expectedSha256 == null || sha == expectedSha256
      if (sizeOk && hashOk && sha != null) {
        emitProgress(finalFile.length(), finalFile.length(), 0L, 0, "ready")
        return mapOf(
          "filePath" to finalFile.absolutePath,
          "sizeBytes" to finalFile.length().toDouble(),
          "sha256" to sha,
        )
      }
      finalFile.delete()
    }

    var totalBytes = expectedSizeBytes ?: -1L
    var reconnectCount = 0

    while (true) {
      if (cancelled.get()) throw DownloadCancelledException()
      val offset = if (partFile.exists()) partFile.length() else 0L
      if (totalBytes > 0L && offset == totalBytes) {
        break
      }
      if (totalBytes > 0L && offset > totalBytes) {
        partFile.delete()
      }

      try {
        val currentOffset = if (partFile.exists()) partFile.length() else 0L
        val connection = openWithRedirects(url, currentOffset)
        activeConnection.set(connection)
        try {
          val code = connection.responseCode
          if (code == HttpURLConnection.HTTP_OK) {
            val contentLength = connection.contentLengthLong
            if (contentLength > 0L) totalBytes = contentLength
            if (currentOffset > 0L) {
              // Server ignored Range header; restart cleanly from byte 0.
              partFile.delete()
            }
            streamToFile(connection, partFile, append = false, startOffset = 0L, totalBytes = totalBytes, reconnectCount = reconnectCount)
          } else if (code == HttpURLConnection.HTTP_PARTIAL) {
            val contentRange = connection.getHeaderField("Content-Range")
            val parsedRange = parseContentRange(contentRange)
            if (parsedRange != null && parsedRange.first != currentOffset) {
              throw FatalDownloadException("Server returned unexpected byte range: $contentRange")
            }
            if (parsedRange != null && parsedRange.second > 0L) {
              totalBytes = parsedRange.second
            } else if (totalBytes <= 0L && connection.contentLengthLong > 0L) {
              totalBytes = currentOffset + connection.contentLengthLong
            }
            streamToFile(connection, partFile, append = true, startOffset = currentOffset, totalBytes = totalBytes, reconnectCount = reconnectCount)
          } else if (code == 416) {
            if (expectedSizeBytes != null && currentOffset == expectedSizeBytes) {
              break
            }
            partFile.delete()
            throw IOException("Range not satisfiable; restarting download.")
          } else if (code in 400..499 && code != 408 && code != 429) {
            throw FatalDownloadException("GitHub returned HTTP $code.")
          } else {
            throw IOException("GitHub returned HTTP $code.")
          }
        } finally {
          connection.disconnect()
          activeConnection.set(null)
        }

        val finalLength = partFile.length()
        if (totalBytes <= 0L || finalLength >= totalBytes) {
          break
        }
        // Connection closed early before reaching totalBytes: resume on a fresh socket.
        reconnectCount += 1
        if (reconnectCount > MAX_RECONNECTS) {
          throw IOException("Download stopped after $MAX_RECONNECTS reconnect attempts.")
        }
      } catch (error: DownloadCancelledException) {
        throw error
      } catch (error: FatalDownloadException) {
        throw error
      } catch (error: DownloadStalledException) {
        reconnectCount += 1
        if (reconnectCount > MAX_RECONNECTS) {
          throw IOException("Download stalled too many times ($MAX_RECONNECTS reconnects).")
        }
        // Stall reconnect is immediate so we get a fresh TCP socket right away.
      } catch (error: IOException) {
        if (cancelled.get()) throw DownloadCancelledException()
        reconnectCount += 1
        if (reconnectCount > MAX_RECONNECTS) {
          throw IOException("Download failed after $MAX_RECONNECTS retries: ${error.message}", error)
        }
        val backoffMs = minOf(1_000L * reconnectCount, 5_000L)
        Thread.sleep(backoffMs)
      }
    }

    if (cancelled.get()) throw DownloadCancelledException()

    val downloadedSize = partFile.length()
    emitProgress(downloadedSize, if (totalBytes > 0L) totalBytes else downloadedSize, 0L, reconnectCount, "verifying")

    if (expectedSizeBytes != null && downloadedSize != expectedSizeBytes) {
      partFile.delete()
      throw IOException("Downloaded APK size mismatch (got $downloadedSize bytes, expected $expectedSizeBytes).")
    }

    val actualSha256 = computeSha256(partFile)
    if (expectedSha256 != null && actualSha256 != expectedSha256) {
      partFile.delete()
      throw IOException("Downloaded APK checksum mismatch.")
    }

    if (finalFile.exists()) finalFile.delete()
    if (!partFile.renameTo(finalFile)) {
      throw IOException("Could not finalize downloaded APK file.")
    }

    emitProgress(downloadedSize, downloadedSize, 0L, reconnectCount, "ready")
    return mapOf(
      "filePath" to finalFile.absolutePath,
      "sizeBytes" to downloadedSize.toDouble(),
      "sha256" to actualSha256,
    )
  }

  private fun openWithRedirects(initialUrl: String, offset: Long): HttpURLConnection {
    var currentUrl = initialUrl
    for (hop in 0 until MAX_REDIRECTS) {
      if (cancelled.get()) throw DownloadCancelledException()
      val connection = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = CONNECT_TIMEOUT_MS
        readTimeout = READ_TIMEOUT_MS
        requestMethod = "GET"
        setRequestProperty("Accept-Encoding", "identity")
        setRequestProperty("Connection", "close")
        setRequestProperty("User-Agent", "T3CodeFork-Android-Updater")
        if (offset > 0L) {
          setRequestProperty("Range", "bytes=$offset-")
        }
      }
      val code = connection.responseCode
      if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
        val location = connection.getHeaderField("Location")
        connection.disconnect()
        if (location.isNullOrBlank()) {
          throw FatalDownloadException("Redirect response missing Location header.")
        }
        currentUrl = URL(URL(currentUrl), location).toString()
        continue
      }
      return connection
    }
    throw FatalDownloadException("Too many redirects while downloading APK.")
  }

  private fun streamToFile(
    connection: HttpURLConnection,
    file: File,
    append: Boolean,
    startOffset: Long,
    totalBytes: Long,
    reconnectCount: Int,
  ) {
    val buffer = ByteArray(BUFFER_SIZE_BYTES)
    var downloaded = startOffset
    val connectionStartedAt = System.currentTimeMillis()
    var lastProgressAt = connectionStartedAt
    var windowStartedAt = connectionStartedAt
    var windowBytes = 0L

    connection.inputStream.use { input ->
      FileOutputStream(file, append).use { output ->
        while (true) {
          if (cancelled.get()) throw DownloadCancelledException()
          val read = input.read(buffer)
          if (read == -1) break
          output.write(buffer, 0, read)
          downloaded += read
          windowBytes += read

          val now = System.currentTimeMillis()
          val sinceLastProgress = now - lastProgressAt
          if (sinceLastProgress >= PROGRESS_INTERVAL_MS) {
            val windowElapsedMs = maxOf(1L, now - windowStartedAt)
            val bytesPerSec = (windowBytes * 1_000L) / windowElapsedMs
            emitProgress(downloaded, totalBytes, bytesPerSec, reconnectCount, "downloading")
            lastProgressAt = now

            if (now - connectionStartedAt >= STALL_WARMUP_MS && windowElapsedMs >= STALL_WINDOW_MS) {
              val remaining = if (totalBytes > 0L) totalBytes - downloaded else Long.MAX_VALUE
              if (remaining > BUFFER_SIZE_BYTES && bytesPerSec < STALL_MIN_BYTES_PER_SEC) {
                output.flush()
                throw DownloadStalledException("Throughput dropped to ${bytesPerSec / 1024} KB/s.")
              }
              windowStartedAt = now
              windowBytes = 0L
            }
          }
        }
        output.flush()
      }
    }
  }

  private fun parseContentRange(header: String?): Pair<Long, Long>? {
    if (header.isNullOrBlank()) return null
    val match = Regex("""bytes\s+(\d+)-\d+/(\d+|\*)""", RegexOption.IGNORE_CASE).find(header.trim())
      ?: return null
    val start = match.groupValues[1].toLongOrNull() ?: return null
    val total = match.groupValues[2].toLongOrNull() ?: -1L
    return start to total
  }

  private fun computeSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(BUFFER_SIZE_BYTES)
    FileInputStream(file).use { input ->
      while (true) {
        if (cancelled.get()) throw DownloadCancelledException()
        val read = input.read(buffer)
        if (read == -1) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun emitProgress(
    downloadedBytes: Long,
    totalBytes: Long,
    bytesPerSecond: Long,
    reconnectCount: Int,
    phase: String,
  ) {
    sendEvent(
      "onDownloadProgress",
      mapOf(
        "downloadedBytes" to downloadedBytes.toDouble(),
        "totalBytes" to totalBytes.toDouble(),
        "bytesPerSecond" to bytesPerSecond.toDouble(),
        "reconnectCount" to reconnectCount,
        "phase" to phase,
      ),
    )
  }
}
