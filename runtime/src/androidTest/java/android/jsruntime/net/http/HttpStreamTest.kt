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

class HttpStreamTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val script = context.assets.open("audit/http-stream.cjs").bufferedReader().use { it.readText() }

    // 用同一份 Node.js 断言检查默认 HTTP 客户端和显式 TCP 连接。
    @Test
    fun streamHttp() = checkStreams(secure = false)

    // 在有证书校验的连接上检查 HTTPS 正常结束、截断、取消和销毁响应。
    @Test
    fun streamHttps() = checkStreams(secure = true)

    // 连接拒绝、响应头之前断开、正文截断和用户取消必须能被普通 Node 脚本区分。
    @Test
    fun fetchFailures() = runBlocking {
        val local = InetAddress.getByName("127.0.0.1")
        ServerSocket(0, 5, local).use { server ->
            server.soTimeout = 8000
            val origin = "http://127.0.0.1:${server.localPort}"
            val closed = ServerSocket(0, 1, local).use { "http://127.0.0.1:${it.localPort}" }
            val source = context.assets.open("audit/fetch-failures.cjs").bufferedReader().use { it.readText() }
            val options = SessionOptions(
                modules = mapOf("check.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin, closed)),
                timeoutMillis = 10000,
            )
            val peer = async(Dispatchers.IO) {
                for (mode in listOf("before", "truncated", "cancel", "close")) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val input = socket.getInputStream().bufferedReader()
                        assertEquals("GET /$mode HTTP/1.1", input.readLine())
                        do {
                            val line = checkNotNull(input.readLine())
                        } while (line.isNotEmpty())
                        if (mode == "truncated" || mode == "cancel") {
                            val reply = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 42\r\n\r\nabc"
                            socket.getOutputStream().write(reply.toByteArray())
                        }
                        if (mode == "cancel") assertEquals(-1, input.read())
                    }
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    assertEquals("ok", session.execute("require('./check.cjs')('$origin', '$closed')"))
                }
            }
            peer.await()
        }
    }

    private fun checkStreams(secure: Boolean) = runBlocking {
        val loopback = InetAddress.getByName("127.0.0.1")
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val listener = if (secure) service.sslContext().serverSocketFactory.createServerSocket(0, 5, loopback)
        else ServerSocket(0, 5, loopback)
        listener.use { server ->
            server.soTimeout = 10000
            val protocol = if (secure) "https" else "http"
            val origin = "$protocol://127.0.0.1:${server.localPort}"
            val endpoint = SocketEndpoint("127.0.0.1", server.localPort, if (secure) Transport.TLS else Transport.TCP)
            val received = Channel<String>(Channel.UNLIMITED)
            val options = SessionOptions(
                modules = mapOf("stream.cjs" to script),
                networkAccess = NetworkAccess(setOf(origin), tlsTrustManager = trust.trustManager),
                socketAccess = SocketAccess(setOf(endpoint), tlsTrustManager = trust.trustManager),
                functions = mapOf("received" to { args ->
                    received.send(args.single().jsonPrimitive.content)
                    JsonNull
                }),
                timeoutMillis = 10000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    for (direct in listOf(false, true)) {
                        for (mode in listOf("normal", "truncated", "destroy", "cancel")) {
                            val peer = async(Dispatchers.IO) {
                                server.accept().use { socket ->
                                    socket.soTimeout = 8000
                                    val input = socket.getInputStream().bufferedReader()
                                    assertEquals("GET /$mode HTTP/1.1", input.readLine())
                                    do {
                                        val line = checkNotNull(input.readLine())
                                    } while (line.isNotEmpty())
                                    val first = "HTTP/1.1 200 OK\r\nConnection: close\r\nX-Test: stream\r\n" +
                                        "Transfer-Encoding: chunked\r\nTrailer: X-End\r\n\r\n2\r\nPi\r\n"
                                    val output = socket.getOutputStream()
                                    output.write(first.toByteArray())
                                    output.flush()
                                    assertEquals("Pi", withTimeout(7000) { received.receive() })
                                    if (mode == "normal") {
                                        output.write("6\r\n你好\r\n0\r\nX-End: one\r\nX-End: two\r\n\r\n".toByteArray())
                                    }
                                }
                            }
                            val result = session.execute("require('./stream.cjs')('$origin', '$mode', $direct, host.received)")
                            assertEquals("$protocol direct=$direct $mode", "ok", result)
                            peer.await()
                        }
                    }
                }
            }
        }
    }
}
