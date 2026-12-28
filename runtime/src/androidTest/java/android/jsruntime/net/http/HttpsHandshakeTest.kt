package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import javax.net.ssl.SSLSocket

class HttpsHandshakeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val address = InetAddress.getByName("127.0.0.1")

    private fun interruptHello(peer: Socket) {
        peer.soTimeout = 5000
        val input = DataInputStream(peer.getInputStream())
        assertEquals(22, input.readUnsignedByte())
        input.readUnsignedShort()
        input.readFully(ByteArray(input.readUnsignedShort()))
    }

    private fun expectNoRetry(server: ServerSocket) {
        server.soTimeout = 250
        try {
            server.accept().use { error("Unexpected retry") }
        } catch (_: SocketTimeoutException) {
            // 失败已经交付，监听队列中不应有第二个请求。
        }
    }

    private suspend fun verify(runtime: JavaScriptRuntime, mode: String, client: String = "fetch") = coroutineScope {
        val host = if (mode == "wrongName") "different.test" else "127.0.0.1"
        val cert = HeldCertificate.Builder().addSubjectAlternativeName(host).build()
        val serverIdentity = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        ServerSocket(0, 4, address).use { server ->
            server.soTimeout = 7000
            val origin = "https://127.0.0.1:${server.localPort}"
            val peer = async(Dispatchers.IO) {
                if (mode in setOf("disabled", "retry", "wrongName")) server.accept().use(::interruptHello)
                if (mode == "disabled") return@async
                server.accept().use { accepted ->
                    val factory = serverIdentity.sslContext().socketFactory
                    val socket = factory.createSocket(accepted, "127.0.0.1", accepted.port, true) as SSLSocket
                    socket.use {
                        socket.useClientMode = false
                        socket.soTimeout = 5000
                        if (mode in setOf("wrongName", "untrusted")) {
                            val received = try {
                                socket.startHandshake()
                                socket.inputStream.read()
                            } catch (_: IOException) {
                                -1
                            }
                            assertEquals(-1, received)
                            return@async
                        }
                        socket.startHandshake()
                        val input = socket.inputStream.bufferedReader()
                        assertEquals("POST /send HTTP/1.1", input.readLine())
                        do {
                            val line = checkNotNull(input.readLine())
                        } while (line.isNotEmpty())
                        assertEquals(42, input.read())
                        if (mode == "sent") return@async
                        val head = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok"
                        socket.outputStream.write(head.toByteArray())
                        socket.outputStream.flush()
                        // 即使从主线程关闭会话，空闲 TLS 连接也要释放。
                        assertEquals(-1, input.read())
                    }
                }
            }
            val access = NetworkAccess(
                origins = setOf(origin),
                tlsTrustManager = trust.trustManager.takeUnless { mode == "untrusted" },
                retryDefaultTlsSite = mode != "disabled",
            )
            val session = runtime.openSession(SessionOptions(networkAccess = access, timeoutMillis = 8000))
            val result = try {
                if (client == "https") {
                    session.execute(
                        """
                        const https = require('node:https')
                        const { once } = require('node:events')
                        const req = https.request('$origin/send', { method: 'POST' })
                        const pending = once(req, 'response')
                        req.end('*')
                        const [res] = await pending
                        await require('node:stream/consumers').text(res)
                        """.trimIndent(),
                    )
                } else {
                    session.execute(
                        """
                        await fetch('$origin/send', { method: 'POST', body: '*' })
                          .then(reply => reply.text(), error => error.cause.code)
                        """.trimIndent(),
                    )
                }
            } finally {
                withContext(Dispatchers.Main) { session.close() }
            }
            when (mode) {
                "untrusted" -> assertEquals("ERR_TLS_HANDSHAKE", result)
                "wrongName" -> assertEquals("ERR_TLS_CERT_ALTNAME_INVALID", result)
                "disabled" -> assertEquals("ECONNRESET", result)
                "sent" -> assertTrue(result in setOf("UND_ERR_SOCKET", "ECONNRESET"))
                else -> assertEquals("ok", result)
            }
            peer.await()
            expectNoRetry(server)
        }
    }

    // 标准 fetch 和 node:https 仅在允许且请求尚未发送时重试，空闲连接可从 UI 线程关闭。
    @Test
    fun interruptedHandshakeBeforePost() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            verify(runtime, "disabled")
            verify(runtime, "retry")
            verify(runtime, "retry", "https")
            verify(runtime, "sent")
        }
    }

    // 原连接不信任或第二次握手证书不匹配时，均不能交付 HTTP 请求头。
    @Test
    fun rejectInvalidCertificates() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            verify(runtime, "untrusted")
            verify(runtime, "wrongName")
        }
    }
}
