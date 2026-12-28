package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException

class FetchEncodingTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val assets = context.assets

    // 核对原生 Node 的压缩响应、协商头、首段交付和取消断开，普通 HTTP 客户端保留原始字节。
    @Test
    fun decodeHttp() = checkEncoding(secure = false)

    // 受信任的 HTTPS 回环额外协商 Brotli，解码与取消行为也应一致。
    @Test
    fun decodeHttps() = checkEncoding(secure = true)

    private suspend fun serve(socket: Socket, name: String, fields: JsonObject, secure: Boolean, received: Channel<Unit>) {
        socket.soTimeout = 8000
        val input = socket.getInputStream().bufferedReader()
        assertEquals("GET /$name HTTP/1.1", input.readLine())
        val headers = buildMap {
            while (true) {
                val line = checkNotNull(input.readLine())
                if (line.isEmpty()) break
                put(line.substringBefore(':').lowercase(), line.substringAfter(':').trim())
            }
        }
        if (name != "node") {
            val default = if (secure) "br, gzip, deflate" else "gzip, deflate"
            assertEquals(name, fields["accept"]?.jsonPrimitive?.content ?: default, headers["accept-encoding"])
        }
        val bytes = assets.open("audit/encoding/$name.bin").use { it.readBytes() }
        val encoding = fields.getValue("encoding").jsonPrimitive.content
        val split = fields["split"]?.jsonPrimitive?.int ?: 0
        val head = "HTTP/1.1 200 OK\r\nContent-Encoding: $encoding\r\nContent-Length: ${bytes.size}\r\n" +
            "X-Original-Encoding: $encoding\r\nX-Original-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        val output = socket.getOutputStream()
        output.write(head.toByteArray())
        if (split != 0) {
            output.write(bytes, 0, split)
            output.flush()
            withTimeout(7000) { received.receive() }
        }
        if (name == "cancel" || name == "discard") {
            try {
                assertEquals(-1, input.read())
            } catch (_: SocketException) {
                // 取消时对端也可以直接复位连接。
            }
        } else {
            output.write(bytes, split, bytes.size - split)
        }
    }

    private fun checkEncoding(secure: Boolean) = runBlocking {
        val source = assets.open("audit/fetch-encoding.cjs").bufferedReader().use { it.readText() }
        val cases = assets.open("audit/encoding/headers.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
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
            val received = Channel<Unit>(Channel.UNLIMITED)
            val options = SessionOptions(
                modules = mapOf("encoding.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin), tlsTrustManager = trust.trustManager),
                functions = mapOf("received" to {
                    received.send(Unit)
                    JsonNull
                }),
                timeoutMillis = 10000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    for ((name, fields) in cases) {
                        val peer = async(Dispatchers.IO) {
                            server.accept().use { serve(it, name, fields.jsonObject, secure, received) }
                        }
                        val result = session.execute(
                            """
                            require('./encoding.cjs').check('$origin', '$name', host.received).catch(error => {
                              const cause = error.cause ?? error
                              throw Error('$protocol $name ' + (cause.code ?? cause.name) + ' ' + cause.message, { cause: error })
                            })
                            """.trimIndent(),
                        )
                        assertEquals("$protocol $name", "ok", result)
                        peer.await()
                    }
                }
            }
        }
    }
}
