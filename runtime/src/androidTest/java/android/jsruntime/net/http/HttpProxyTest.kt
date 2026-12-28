package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.http.HttpClientFixture.headers
import android.jsruntime.net.http.HttpClientFixture.server
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import javax.net.ssl.SSLSocket

class HttpProxyTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 用不同回环端口检查代理请求行、目标直连、撤销和两个独立的授权边界。
    @Test
    fun sessionProxyRouting() = runBlocking {
        fun receive(server: ServerSocket, marker: String) = async(Dispatchers.IO) {
            List(2) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    val first = input.readLine()
                    input.headers()
                    val response = "HTTP/1.1 200 OK\r\nContent-Length: ${marker.length}\r\nConnection: close\r\n\r\n$marker"
                    socket.getOutputStream().write(response.toByteArray())
                    first
                }
            }
        }
        server().use { target ->
            server().use { relay ->
                val origin = "http://127.0.0.1:${target.localPort}"
                val proxy = "http://127.0.0.1:${relay.localPort}"
                val direct = receive(target, "direct")
                val forwarded = receive(relay, "proxy")
                JavaScriptRuntime.connect(context).use { runtime ->
                    val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin), proxies = setOf(proxy)))
                    runtime.openSession(options).use { session ->
                        val result = session.execute(
                            """
                            const http = require('node:http')
                            const call = path => new Promise((resolve, reject) => {
                              http.get('$origin' + path, res => {
                                require('stream/consumers').text(res).then(resolve, reject)
                              }).on('error', reject)
                            })
                            const restore = http.setGlobalProxyFromEnv({ HTTP_PROXY: '$proxy' })
                            const first = await (await fetch('$origin/api')).text()
                            const second = await call('/request')
                            const blocked = await fetch('$proxy/other').catch(error => error.message)
                            restore()
                            const third = await call('/restored')
                            const skip = http.setGlobalProxyFromEnv({
                              http_proxy: '$proxy', no_proxy: '127.0.0.1:${target.localPort}'
                            })
                            const fourth = await (await fetch('$origin/bypass')).text()
                            skip()
                            const deny = http.setGlobalProxyFromEnv({ HTTP_PROXY: '$origin' })
                            const rejected = await fetch('$origin/denied').catch(error => error.code)
                            deny()
                            ;[first, second, third, fourth, blocked, rejected]
                            """.trimIndent(),
                        )
                        assertEquals("""["proxy","proxy","direct","direct","Network origin denied","EACCES"]""", result)
                    }
                }
                assertEquals(listOf("GET $origin/api HTTP/1.1", "GET $origin/request HTTP/1.1"), forwarded.await())
                assertEquals(listOf("GET /restored HTTP/1.1", "GET /bypass HTTP/1.1"), direct.await())
            }
        }
    }

    // 用与原生 Node 相同的请求核对绕过规则、代理认证、重复头和分块响应尾部字段。
    @Test
    fun proxyCredentialsAndHttpFields() = runBlocking {
        val source = context.assets.open("audit/http-exchange.cjs").bufferedReader().use { it.readText() }
        fun receive(server: ServerSocket, marker: String, count: Int) = async(Dispatchers.IO) {
            List(count) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    val line = checkNotNull(input.readLine())
                    val fields = generateSequence { input.readLine()?.takeIf { it.isNotEmpty() } }.toList()
                    val reply = "HTTP/1.1 200 OK\r\nX-Test: one\r\nx-test: two\r\n" +
                        "Set-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Type: text/plain\r\nContent-Type: test/value\r\n" +
                        "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n" +
                        "${marker.length}\r\n$marker\r\n0\r\nX-Result: one\r\nX-Result: two\r\n\r\n"
                    if (line.startsWith("REPORT")) {
                        assertEquals('x'.code, input.read())
                        assertEquals(2, fields.count { it.startsWith("X-Repeat:", ignoreCase = true) })
                    }
                    socket.getOutputStream().write(reply.toByteArray())
                    assertFalse(fields.any { it.startsWith("Cookie:", ignoreCase = true) })
                    val auth = fields.filter { it.startsWith("Proxy-Authorization:", ignoreCase = true) }
                    if (marker == "proxy") assertEquals("Basic dXNlcjpwQHNz", auth.single().substringAfter(": "))
                    else assertTrue(auth.isEmpty())
                    line
                }
            }
        }
        server().use { target ->
            server().use { relay ->
                val origin = "http://127.0.0.1:${target.localPort}"
                val proxy = "127.0.0.1:${relay.localPort}"
                val direct = receive(target, "direct", 6)
                val forwarded = receive(relay, "proxy", 3)
                val options = SessionOptions(
                    modules = mapOf("http-exchange.cjs" to source),
                    networkAccess = NetworkAccess(setOf(origin), setOf("http://$proxy")),
                )
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(options).use { session ->
                        assertEquals("ok", session.execute("require('./http-exchange.cjs')('$origin', 'http://user:p%40ss@$proxy')"))
                    }
                }
                assertEquals(listOf(0, 4, 6).map { "REPORT $origin/check-$it HTTP/1.1" }, forwarded.await())
                val expected = listOf(1, 2, 3, 5, 7).map { "REPORT /check-$it HTTP/1.1" }
                assertEquals(listOf("GET /fetch HTTP/1.1") + expected, direct.await())
            }
        }
    }

    // HTTPS 代理先验证自己的证书，连接隧道后再以目标信任链单独握手，代理凭据不传给目标。
    @Test
    fun proxyTlsAndTunnel() = runBlocking {
        val proxy = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val origin = HeldCertificate.Builder().addSubjectAlternativeName("origin.test").build()
        val proxyService = HandshakeCertificates.Builder().heldCertificate(proxy).build()
        val originService = HandshakeCertificates.Builder().heldCertificate(origin).build()
        val proxyTrust = HandshakeCertificates.Builder().addTrustedCertificate(proxy.certificate).build()
        val originTrust = HandshakeCertificates.Builder().addTrustedCertificate(origin.certificate).build()
        val address = InetAddress.getByName("127.0.0.1")
        proxyService.sslContext().serverSocketFactory.createServerSocket(0, 3, address).use { server ->
            server.soTimeout = 10000
            val peer = async(Dispatchers.IO) {
                val ok = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                for (secure in listOf(false, true)) {
                    (server.accept() as SSLSocket).use { socket ->
                        socket.soTimeout = 5000
                        socket.startHandshake()
                        val input = socket.inputStream.bufferedReader()
                        val request = input.readLine()
                        assertEquals("Basic dXNlcjpwQHNz", input.headers()["proxy-authorization"])
                        if (secure) {
                            assertEquals("CONNECT origin.test:443 HTTP/1.1", request)
                            socket.outputStream.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
                            val factory = originService.sslContext().socketFactory
                            (factory.createSocket(socket, "origin.test", 443, false) as SSLSocket).use { target ->
                                target.useClientMode = false
                                target.startHandshake()
                                val reader = target.inputStream.bufferedReader()
                                assertEquals("GET /secure HTTP/1.1", reader.readLine())
                                assertFalse("proxy-authorization" in reader.headers())
                                target.outputStream.write(ok.toByteArray())
                            }
                        } else {
                            assertEquals("GET http://origin.test/plain HTTP/1.1", request)
                            socket.outputStream.write(ok.toByteArray())
                        }
                    }
                }
            }
            val relay = "127.0.0.1:${server.localPort}"
            val access = NetworkAccess(
                origins = setOf("http://origin.test", "https://origin.test"),
                proxies = setOf("https://$relay"),
                tlsTrustManager = originTrust.trustManager,
                proxyTlsContext = proxyTrust.sslContext(),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(networkAccess = access, timeoutMillis = 15000)).use { session ->
                    val result = session.execute(
                        """
                        const proxy = 'https://user:p%40ss@$relay'
                        const restore = require('http').setGlobalProxyFromEnv({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy })
                        const plain = await fetch('http://origin.test/plain')
                        require('tls').DEFAULT_ECDH_CURVE = 'X25519:P-256:P-384:P-521:X25519MLKEM768'
                        const secure = await fetch('https://origin.test/secure')
                        restore()
                        ;[await plain.text(), await secure.text()]
                        """.trimIndent(),
                    )
                    assertEquals("""["ok","ok"]""", result)
                }
            }
            peer.await()
        }
    }

    // 代理证书虽然在代理信任链内，但主机名不匹配时不能发送认证或请求。
    @Test
    fun proxyTlsRejectsWrongHost() = runBlocking {
        val wrong = HeldCertificate.Builder().addSubjectAlternativeName("wrong.test").build()
        val service = HandshakeCertificates.Builder().heldCertificate(wrong).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(wrong.certificate).build()
        val address = InetAddress.getByName("127.0.0.1")
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, address).use { server ->
            server.soTimeout = 5000
            val peer = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    try {
                        socket.getInputStream().read()
                    } catch (_: IOException) {
                        -1
                    }
                }
            }
            val proxy = "https://127.0.0.1:${server.localPort}"
            val access = NetworkAccess(setOf("http://origin.test"), setOf(proxy), proxyTlsContext = trust.sslContext())
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(networkAccess = access)).use { session ->
                    val refused = session.execute(
                        """
                        require('http').setGlobalProxyFromEnv({ HTTP_PROXY: '$proxy' })
                        fetch('http://origin.test/plain').then(() => false, () => true)
                        """.trimIndent(),
                    )
                    assertEquals("true", refused)
                }
            }
            assertEquals(-1, peer.await())
        }
    }
}
