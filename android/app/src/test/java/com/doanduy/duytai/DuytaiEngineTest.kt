package com.doanduy.duytai

import com.doanduy.duytai.core.DuytaiEngine
import com.doanduy.duytai.core.FormatCatalog
import com.doanduy.duytai.core.JobStatus
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.ServerSocket
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.Executors
import kotlin.random.Random

class DuytaiEngineTest {

    @Test
    fun formatCatalogCategorizesAndSanitizesSafely() {
        assertEquals("Firmware_ISO", FormatCatalog.categorize("UniversalMac_14.5_23F79_Restore.ipsw", null))
        assertEquals("Programs", FormatCatalog.categorize("Duytai.apk", null))
        assertEquals("Compressed", FormatCatalog.categorize("archive.r01", null))
        assertEquals("Video", FormatCatalog.categorize("movie.mkv", null))
        assertEquals("Music", FormatCatalog.categorize("track.flac", null))
        assertEquals("Documents", FormatCatalog.categorize("spec.pdf", null))

        val traversal = FormatCatalog.sanitizeFileName("../../etc/passwd")
        assertFalse(traversal.contains('/'))
        assertFalse(traversal.contains(".."))
        val dotOnly = FormatCatalog.sanitizeFileName("...")
        assertTrue(dotOnly.startsWith("download_"))
        val controlChars = FormatCatalog.sanitizeFileName("file\u0000\n\rname.zip")
        assertEquals("filename.zip", controlChars)
    }

    @Test
    fun multiSegmentDownloadRestartAndValidationWork() = runBlocking {
        val payload = Random(42).nextBytes(2 * 1024 * 1024)
        val expectedSha = MessageDigest.getInstance("SHA-256")
            .digest(payload)
            .joinToString("") { "%02x".format(it) }

        val serverSocket = ServerSocket(0)
        val pool = Executors.newCachedThreadPool()
        val serverThread = Thread {
            while (!serverSocket.isClosed) {
                try {
                    val client = serverSocket.accept()
                    pool.submit {
                        client.use { sock ->
                            val reader = BufferedReader(InputStreamReader(sock.getInputStream()))
                            val reqLine = reader.readLine() ?: return@submit
                            var rangeHeader: String? = null
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isBlank()) break
                                if (line.startsWith("Range:", ignoreCase = true)) {
                                    rangeHeader = line.substringAfter(':').trim()
                                }
                            }
                            val out = sock.getOutputStream()
                            val method = reqLine.substringBefore(' ')
                            val path = reqLine.split(' ').getOrNull(1) ?: "/"
                            val ignoreRange = path.contains("norange")
                            if (method == "HEAD") {
                                val acceptR = if (ignoreRange) "none" else "bytes"
                                val hdr = "HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nAccept-Ranges: $acceptR\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n"
                                out.write(hdr.toByteArray())
                            } else if (!ignoreRange && rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                                val spec = rangeHeader.removePrefix("bytes=")
                                val start = spec.substringBefore('-').toInt()
                                val endStr = spec.substringAfter('-')
                                val end = if (endStr.isBlank()) payload.size - 1 else endStr.toInt().coerceAtMost(payload.size - 1)
                                val len = end - start + 1
                                val hdr = "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes $start-$end/${payload.size}\r\nContent-Length: $len\r\nAccept-Ranges: bytes\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n"
                                out.write(hdr.toByteArray())
                                out.write(payload, start, len)
                            } else {
                                val hdr = "HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nAccept-Ranges: none\r\nConnection: close\r\n\r\n"
                                out.write(hdr.toByteArray())
                                out.write(payload)
                            }
                            out.flush()
                        }
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { start() }

        val tempDir: File = Files.createTempDirectory("duytai-android-test").toFile()
        val engine = DuytaiEngine(tempDir, context = null, workerThreads = 8, allowLocalhostForTests = true)
        try {
            // Verify 206 Content-Range validator
            assertTrue(engine.validate206ContentRange("bytes 100-199/1000", 100, 199, 1000))
            assertFalse(engine.validate206ContentRange("bytes 0-199/1000", 100, 199, 1000))
            assertFalse(engine.validate206ContentRange("bytes 100-199/9999", 100, 199, 1000))
            assertFalse(engine.validate206ContentRange(null, 100, 199, 1000))

            suspend fun waitTerminal(jobId: String): com.doanduy.duytai.core.DownloadJobState? {
                var state = engine.jobList.value.firstOrNull { it.id == jobId }
                var tries = 0
                while (tries < 80) {
                    delay(150)
                    state = engine.jobList.value.firstOrNull { it.id == jobId }
                    if (state?.status == JobStatus.COMPLETED || state?.status == JobStatus.ERROR) break
                    tries++
                }
                return state
            }

            val id = engine.enqueue("http://127.0.0.1:${serverSocket.localPort}/test_firmware.ipsw", maxConnections = 8)
            val doneState = waitTerminal(id)
            assertEquals(JobStatus.COMPLETED, doneState?.status)
            assertEquals(payload.size.toLong(), doneState?.downloadedBytes)
            assertEquals(expectedSha, doneState?.sha256)
            assertTrue(File(tempDir, "Firmware_ISO/test_firmware.ipsw").exists())

            // Verify non-range HTTP 200 fallback integrity
            val nrId = engine.enqueue("http://127.0.0.1:${serverSocket.localPort}/norange_sample.bin", maxConnections = 4)
            val nrState = waitTerminal(nrId)
            assertEquals(JobStatus.COMPLETED, nrState?.status)
            assertEquals(expectedSha, nrState?.sha256)

            // Verify restart() cleans previous partial/completed file and redownloads cleanly from 0
            engine.restart(id)
            val restartedState = waitTerminal(id)
            assertEquals(JobStatus.COMPLETED, restartedState?.status)
            assertEquals(payload.size.toLong(), restartedState?.downloadedBytes)
            assertEquals(expectedSha, restartedState?.sha256)

            // Verify deleteBatch() cleans up file and does not leave resurrected journal
            engine.deleteBatch(listOf(nrId))
            delay(400)
            assertFalse(File(tempDir, "Firmware_ISO/norange_sample.bin").exists())
            assertFalse(File(tempDir, "Firmware_ISO/norange_sample.bin.hyper.json").exists())

            // Non-HTTP file:// jobs must refuse restart cleanly without wiping files on disk
            val localFile = File(tempDir, "keep_intact.bin").apply { writeText("SAFE_BYTES") }
            val badId = engine.enqueue("file://${localFile.absolutePath}", startImmediately = false)
            engine.restart(badId)
            val badState = engine.jobList.value.firstOrNull { it.id == badId }
            assertEquals(JobStatus.ERROR, badState?.status)
            assertTrue(localFile.exists() && localFile.readText() == "SAFE_BYTES")
        } finally {
            engine.shutdown()
            serverSocket.close()
            serverThread.join(1000)
            pool.shutdownNow()
            tempDir.deleteRecursively()
        }
    }
}
