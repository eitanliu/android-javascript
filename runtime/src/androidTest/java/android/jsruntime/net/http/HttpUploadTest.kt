package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException

class HttpUploadTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 检查 HTTP 请求在结束前送达首段，流式与已知长度的请求均按顺序交付。
    @Test
    fun uploadHttp() = checkUploads(secure = false)

    // 同样的上传和取消行为经过系统 TLS 认证的连接。
    @Test
    fun uploadHttps() = checkUploads(secure = true)

    private fun checkUploads(secure: Boolean) = runBlocking {
        val loopback = InetAddress.getByName("127.0.0.1")
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val listener = if (secure) service.sslContext().serverSocketFactory.createServerSocket(0, 5, loopback)
        else ServerSocket(0, 5, loopback)
        listener.use { server ->
            server.soTimeout = 8000
            val protocol = if (secure) "https" else "http"
            val origin = "$protocol://127.0.0.1:${server.localPort}"
            val endpoint = SocketEndpoint("127.0.0.1", server.localPort, if (secure) Transport.TLS else Transport.TCP)
            val stages = Channel<String>(Channel.UNLIMITED)
            val source = context.assets.open("audit/http-upload.cjs").bufferedReader().use { it.readText() }
            val options = SessionOptions(
                modules = mapOf("upload.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin), tlsTrustManager = trust.trustManager),
                socketAccess = SocketAccess(setOf(endpoint), tlsTrustManager = trust.trustManager),
                functions = mapOf("received" to { args ->
                    assertEquals(args.single().jsonPrimitive.content, withTimeout(6000) { stages.receive() })
                    JsonNull
                }),
                timeoutMillis = 10000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    for (mode in listOf("stream", "iterable", "node", "direct", "flush", "fixed", "cancel")) {
                        val peer = async(Dispatchers.IO) {
                            server.accept().use { socket ->
                                socket.soTimeout = 5000
                                val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                                assertEquals("POST /$mode HTTP/1.1", input.readLine())
                                val headers = generateSequence(input::readLine).takeWhile { it.isNotEmpty() }.associate {
                                    it.substringBefore(':').lowercase() to it.substringAfter(':').trim()
                                }
                                val chunked = mode != "fixed"
                                if (chunked) assertEquals("chunked", headers["transfer-encoding"])
                                else assertEquals("8", headers["content-length"])
                                if (mode == "flush") stages.send("headers")
                                fun part(length: Int): String {
                                    if (chunked) assertEquals(length, input.readLine().toInt(16))
                                    val bytes = ByteArray(length) { input.read().also { check(it >= 0) }.toByte() }
                                    if (chunked) assertEquals("", input.readLine())
                                    return bytes.decodeToString()
                                }
                                assertEquals("Pi", part(2))
                                stages.send("body")
                                if (mode == "cancel") {
                                    val end = try {
                                        input.read()
                                    } catch (_: SocketException) {
                                        -1
                                    }
                                    assertEquals(-1, end)
                                } else {
                                    assertEquals("你好", part(6))
                                    if (chunked) assertEquals("", part(0))
                                    val response = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok"
                                    socket.getOutputStream().write(response.toByteArray())
                                }
                            }
                        }
                        val result = session.execute("require('./upload.cjs')('$origin', '$mode', host.received)")
                        assertEquals("$protocol $mode", if (mode == "cancel") "cancelled" else "ok", result)
                        peer.await()
                    }
                }
            }
        }
    }
}
