package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import javax.net.ssl.SSLSocket

class NetworkTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 关闭 HTTP 长连接后重新握手，核对同一 Agent 的 TLS 缓存以及不同会话和禁用缓存的隔离。
    @Test
    fun httpsClientSessionCacheIsScoped() = runBlocking {
        val certificate = HeldCertificate.Builder().commonName("loopback").addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        val source = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
        val local = InetAddress.getByName("127.0.0.1")
        val first = HttpsClients(source)
        val second = HttpsClients(source)
        try {
            val active = first.forAgent(1, 4)
            assertSame(trust.trustManager, active.x509TrustManager)
            assertSame(active, first.forAgent(1, 4))
            assertNotSame(active, first.forAgent(2, 4))
            assertNotSame(active, second.forAgent(1, 4))
            service.sslContext().serverSocketFactory.createServerSocket(0, 5, local).use { server ->
                server.soTimeout = 5000
                val peer = async(Dispatchers.IO) {
                    List(5) {
                        (server.accept() as SSLSocket).use { socket ->
                            socket.soTimeout = 5000
                            socket.enabledProtocols = arrayOf("TLSv1.2")
                            socket.startHandshake()
                            val input = socket.inputStream.bufferedReader()
                            assertEquals("GET / HTTP/1.1", input.readLine())
                            input.headers()
                            val response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                            socket.outputStream.write(response.toByteArray())
                            socket.session.id
                        }
                    }
                }
                val request = Request.Builder().url("https://127.0.0.1:${server.localPort}/").build()
                val disabled = first.forAgent(3, 0)
                val another = first.forAgent(3, 0)
                assertNotSame(disabled.sslSocketFactory, another.sslSocketFactory)
                for (client in listOf(active, first.forAgent(1, 4), second.forAgent(1, 4), disabled, another)) {
                    client.newCall(request).execute().use { response ->
                        assertEquals("ok", response.body.string())
                    }
                }
                val ids = peer.await()
                assertTrue(ids.all { it.isNotEmpty() })
                assertTrue(ids[0].contentEquals(ids[1]))
                assertFalse(ids[0].contentEquals(ids[2]))
                assertFalse(ids[3].contentEquals(ids[4]))
            }
            assertNotSame(active, first.forAgent(1, 0))
            assertNotSame(active, first.forAgent(1, 4))
        } finally {
            first.close()
            second.close()
        }
        assertTrue(runCatching { first.forAgent(1, 4) }.isFailure)
    }

    // 自定义连接延迟交付时只发送一次请求，失败不回退到默认客户端，显式 Agent 优先。
    @Test
    fun delayedHttpConnectionUsesSelectedSocket() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val lines = async(Dispatchers.IO) {
                List(2) {
                    server.accept().use { peer ->
                        peer.soTimeout = 5000
                        val input = peer.getInputStream().bufferedReader()
                        val line = input.readLine()
                        input.headers()
                        val response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                        peer.getOutputStream().write(response.toByteArray())
                        line
                    }
                }
            }
            val target = SocketEndpoint("127.0.0.1", server.localPort, Transport.TCP)
            val options = SessionOptions(
                socketAccess = SocketAccess(setOf(target)),
                networkAccess = NetworkAccess(setOf(origin)),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const http = require('http')
                        const { once } = require('events')
                        const fail = http.get('$origin/fail', {
                          createConnection(options, done) {
                            setTimeout(() => done(new Error('no socket')), 10)
                          }
                        })
                        const trace = [(await once(fail, 'error'))[0].message]
                        fail.destroy()
                        for (const mode of ['direct', 'agent']) {
                          const connect = (options, done) => {
                            setTimeout(() => {
                              trace.push('connect')
                              done(null, require('net').connect(options))
                            }, 10)
                          }
                          const options = { createConnection: connect }
                          if (mode === 'agent') {
                            options.agent = new http.Agent()
                            options.agent.createConnection = connect
                            options.createConnection = () => { throw new Error('unexpected connection') }
                          }
                          const request = http.request('$origin/' + mode, options)
                          request.on('socket', () => trace.push('socket'))
                          request.on('finish', () => trace.push('finish'))
                          const received = once(request, 'response')
                          request.flushHeaders()
                          request.end()
                          const [response] = await received
                          trace.push(await require('stream/consumers').text(response))
                          options.agent?.destroy()
                        }
                        trace
                        """.trimIndent(),
                    )
                    assertEquals("""["no socket","connect","socket","finish","ok","connect","socket","finish","ok"]""", result)
                }
            }
            assertEquals(listOf("GET /direct HTTP/1.1", "GET /agent HTTP/1.1"), lines.await())
        }
    }

    // 显式指定套接字时，代理建连与 HTTP 请求使用各自授权，双方尾部字段实际经过网络。
    @Test
    fun explicitAgentSocketAndTrailers() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val lines = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    val input = peer.getInputStream().bufferedReader()
                    val line = input.readLine()
                    val headers = input.headers()
                    val chunks = List(5) { input.readLine() }
                    val response = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-Ack\r\n" +
                        "Set-Cookie: private=1\r\nConnection: close\r\n\r\n2\r\nok\r\n0\r\nX-Ack: yes\r\n\r\n"
                    peer.getOutputStream().write(response.toByteArray())
                    assertEquals("chunked", headers["transfer-encoding"])
                    assertEquals(listOf("4", "test", "0", "X-Result: sent", ""), chunks)
                    line
                }
            }
            val target = SocketEndpoint("127.0.0.1", server.localPort, Transport.TCP)
            val options = SessionOptions(
                socketAccess = SocketAccess(setOf(target)),
                networkAccess = NetworkAccess(setOf(origin)),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const http = require('http')
                        const agent = new http.Agent()
                        const target = { host: '127.0.0.1', port: ${server.localPort} }
                        const request = http.request('$origin/initial', { agent, method: 'POST' })
                        request.path = '/changed?a=1'
                        request.setNoDelay(true)
                        request.setSocketKeepAlive(true)
                        const received = require('events').once(request, 'response')
                        agent.createSocket(request, target, (error, socket) => request.onSocket(socket, error))
                        request.setHeader('Trailer', 'X-Result')
                        request.addTrailers({ 'X-Result': 'sent' })
                        request.end('test')
                        const [res] = await received
                        const text = await require('stream/consumers').text(res)
                        ;[res.statusCode, text, res.trailers['x-ack'], res.headers['set-cookie']]
                        """.trimIndent(),
                    )
                    assertEquals("""[200,"ok","yes",["private=1"]]""", result)
                }
            }
            assertEquals("POST /changed?a=1 HTTP/1.1", lines.await())
        }
    }

    private fun server(): ServerSocket =
        ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).apply {
            soTimeout = 5000
        }

    private fun BufferedReader.headers(): Map<String, String> = buildMap {
        while (true) {
            val line = checkNotNull(readLine())
            if (line.isEmpty()) break
            put(line.substringBefore(':').lowercase(), line.substringAfter(':').trim())
        }
    }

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

    // HTTPS 在发送任何 HTTP 数据前核对实际协商组，配置不匹配时对端只能收到握手。
    @Test
    fun checkHttpsNamedGroupsBeforeSending() = runBlocking {
        val key = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(key).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(key.certificate).build()
        val address = InetAddress.getByName("127.0.0.1")
        service.sslContext().serverSocketFactory.createServerSocket(0, 2, address).use { server ->
            server.soTimeout = 7000
            val peer = async(Dispatchers.IO) {
                List(2) { index ->
                    (server.accept() as SSLSocket).use { socket ->
                        socket.soTimeout = 5000
                        socket.enabledProtocols = arrayOf("TLSv1.2")
                        socket.startHandshake()
                        val input = socket.inputStream.bufferedReader()
                        if (index == 1) return@use input.readLine()
                        val line = input.readLine()
                        input.headers()
                        val response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                        socket.outputStream.write(response.toByteArray())
                        line
                    }
                }
            }
            val origin = "https://127.0.0.1:${server.localPort}"
            val access = NetworkAccess(setOf(origin), tlsTrustManager = trust.trustManager)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(networkAccess = access, timeoutMillis = 15000)).use { session ->
                    val result = session.execute(
                        """
                        const tls = require('tls')
                        const https = require('https')
                        const call = ecdhCurve => new Promise((resolve, reject) => {
                          https.get('$origin/test', { ecdhCurve, agent: false }, response => {
                            require('stream/consumers').text(response).then(resolve, reject)
                          }).on('error', reject)
                        })
                        const ok = await call('X25519:P-256:P-384:P-521')
                        const denied = await call('X448').catch(error => error.code)
                        ;[tls.getCACertificates().length, ok, denied]
                        """.trimIndent(),
                    )
                    assertEquals("""[1,"ok","ERR_TLS_NO_SUITABLE_GROUP"]""", result)
                }
            }
            assertEquals(listOf("GET /test HTTP/1.1", null), peer.await())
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

    // 接到 bodySent 才发响应头，接到第一个响应块的通知才发尾段和尾字段，验证实际流式顺序。
    @Test
    fun fetchDiagnostics() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val sent = CompletableDeferred<Unit>()
            val first = CompletableDeferred<Unit>()
            val source = context.assets.open("audit/fetch-diagnostics.cjs").bufferedReader().use { it.readText() }
            val options = SessionOptions(
                modules = mapOf("check.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin)),
                functions = mapOf("seen" to { data ->
                    when (data.single().jsonPrimitive.content) {
                        "sent" -> sent.complete(Unit)
                        "first" -> first.complete(Unit)
                    }
                    JsonNull
                }),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val peer = async(Dispatchers.IO) {
                        server.accept().use { socket ->
                            socket.soTimeout = 5000
                            val input = socket.getInputStream().bufferedReader()
                            assertEquals("POST /stream?value=1 HTTP/1.1", input.readLine())
                            val fields = input.headers()
                            assertEquals("*/*", fields["accept"])
                            assertEquals("*", fields["accept-language"])
                            assertEquals("cors", fields["sec-fetch-mode"])
                            assertEquals("node", fields["user-agent"])
                            assertEquals("hello", CharArray(5) { input.read().toChar() }.concatToString())
                            withTimeout(5000) { sent.await() }
                            val output = socket.getOutputStream().bufferedWriter()
                            output.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n")
                            output.write("Transfer-Encoding: chunked\r\nTrailer: X-End\r\nConnection: close\r\n\r\n")
                            output.write("5\r\nfirst\r\n")
                            output.flush()
                            withTimeout(5000) { first.await() }
                            output.write("6\r\nsecond\r\n0\r\nX-End: done\r\n\r\n")
                            output.flush()
                        }
                    }
                    assertEquals("ok", session.execute("await require('./check.cjs')('$origin', host.seen)"))
                    peer.await()
                }
            }
        }
    }

    // 实际上传两块，保留显式请求头，响应中断后不再发布结束事件。
    @Test
    fun abortFetchDiagnostics() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val source = context.assets.open("audit/fetch-diagnostics.cjs").bufferedReader().use { it.readText() }
            val options = SessionOptions(
                modules = mapOf("check.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin)),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val peer = async(Dispatchers.IO) {
                        server.accept().use { socket ->
                            socket.soTimeout = 5000
                            val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                            assertEquals("POST /cancel HTTP/1.1", input.readLine())
                            val headers = input.headers()
                            assertEquals("client", headers["user-agent"])
                            assertEquals("zh", headers["accept-language"])
                            assertEquals("text/plain", headers["accept"])
                            assertEquals("chunked", headers["transfer-encoding"])
                            val body = mutableListOf<Int>()
                            while (true) {
                                val size = input.readLine().toInt(16)
                                repeat(size) { body.add(input.read()) }
                                assertEquals("", input.readLine())
                                if (size == 0) break
                            }
                            assertEquals(listOf(1, 2, 3, 4, 5), body)
                            val output = socket.getOutputStream()
                            output.write("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nhello".encodeToByteArray())
                            output.flush()
                            try {
                                assertEquals(-1, input.read())
                            } catch (_: SocketException) {
                                // 取消后也可能直接复位连接。
                            }
                        }
                    }
                    assertEquals("ok", session.execute("await require('./check.cjs').cancel('$origin')"))
                    peer.await()
                }
            }
        }
    }

    // 本地回显服务核对 POST 的路径、查询参数、请求头和原始字节，响应 Cookie 不在请求间共享。
    @Test
    fun postAndReadBody() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val received = async(Dispatchers.IO) {
                List(2) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                        val line = input.readLine()
                        val headers = input.headers()
                        assertFalse("cookie" in headers)
                        val body = if (line.startsWith("POST /node")) {
                            assertEquals("chunked", headers["transfer-encoding"])
                            assertFalse("content-length" in headers)
                            val chunks = buildList {
                                while (true) {
                                    val size = input.readLine().toInt(16)
                                    if (size == 0) break
                                    add(ByteArray(size) { input.read().also { check(it >= 0) }.toByte() }.decodeToString())
                                    assertEquals("", input.readLine())
                                }
                            }
                            assertEquals("", input.readLine())
                            assertEquals(listOf("hello ", "world"), chunks)
                            chunks.joinToString("").toByteArray()
                        } else {
                            ByteArray(headers.getValue("content-length").toInt()) {
                                input.read().also { check(it >= 0) }.toByte()
                            }
                        }
                        val response = "HTTP/1.1 201 Created\r\nContent-Length: ${body.size}\r\n" +
                            "X-Reply: ok\r\nSet-Cookie: private=1\r\nConnection: close\r\n\r\n"
                        socket.getOutputStream().apply {
                            write(response.toByteArray())
                            write(body)
                        }
                        Triple(line, headers["x-request"], body.decodeToString())
                    }
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)))
                runtime.openSession(options).use { session ->
                    val fetch = session.execute(
                        """
                        const request = new Request('$origin/fetch', {
                          method: 'POST',
                          headers: { 'X-Request': 'fetch' },
                          body: '你好'
                        })
                        const response = await fetch(request)
                        const copy = response.clone()
                        ;[request.bodyUsed, response.status, response.headers.get('X-Reply'),
                          response.headers.getSetCookie(), await response.text(), await copy.text()]
                        """.trimIndent(),
                    )
                    assertEquals("""[true,201,"ok",["private=1"],"你好","你好"]""", fetch)
                    val node = session.execute(
                        """
                        new Promise((resolve, reject) => {
                          const req = require('node:http').request({
                            hostname: '127.0.0.1',
                            port: ${server.localPort},
                            method: 'POST',
                            path: '/node?param=a?b'
                          }, res => {
                            const chunks = []
                            res.on('data', bytes => chunks.push(bytes))
                            res.on('end', () => resolve(Buffer.concat(chunks).toString()))
                          })
                          req.on('error', reject)
                          req.setHeader('X-Request', 'node')
                          req.write('hello ', () => req.end('world'))
                        })
                        """.trimIndent(),
                    )
                    assertEquals("hello world", node)
                }
            }
            assertEquals(
                listOf(
                    Triple("POST /fetch HTTP/1.1", "fetch", "你好"),
                    Triple("POST /node?param=a?b HTTP/1.1", "node", "hello world"),
                ),
                received.await(),
            )
        }
    }

    // 回显实际发送的多段表单和分隔符，验证重复字段、中文与非文本文件。
    @Test
    fun roundTripFormData() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val received = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                    assertEquals("POST /upload HTTP/1.1", input.readLine())
                    val headers = input.headers()
                    val type = headers.getValue("content-type")
                    assertTrue(type.startsWith("multipart/form-data; boundary="))
                    val body = ByteArray(headers.getValue("content-length").toInt()) {
                        input.read().also { check(it >= 0) }.toByte()
                    }
                    val wire = body.toString(Charsets.ISO_8859_1)
                    assertTrue(wire.startsWith("--" + type.substringAfter("boundary=") + "\r\n"))
                    assertTrue(wire.contains("name=\"upload\"; filename=\"image.bin\""))
                    assertTrue(wire.contains("\r\n\r\n\u0000\u00ff*\r\n"))
                    val head = "HTTP/1.1 200 OK\r\nContent-Type: $type\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                    with(socket.getOutputStream()) {
                        write(head.toByteArray())
                        write(body)
                    }
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)), timeoutMillis = 10000)
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const form = new FormData()
                        form.append('part', '中文')
                        form.append('part', 'Pi')
                        form.append('upload', new Blob([Uint8Array.of(0, 255, 42)]), 'image.bin')
                        const reply = await fetch('$origin/upload', { method: 'POST', body: form })
                        const echoed = await reply.formData()
                        const file = echoed.get('upload')
                        ;[...echoed.getAll('part'), file.name, ...await file.bytes()]
                        """.trimIndent(),
                    )
                    assertEquals("""["中文","Pi","image.bin",0,255,42]""", result)
                }
            }
            received.await()
        }
    }

    // 在尚未交付下一块时，取消读者和直接销毁会话都会中断真实网络读取。
    @Test
    fun releaseStreamingResponse() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)), timeoutMillis = 10000)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (cancelReader in listOf(true, false)) {
                    val disconnected = async(Dispatchers.IO) {
                        server.accept().use { peer ->
                            peer.soTimeout = 5000
                            val input = peer.getInputStream().bufferedReader()
                            assertEquals("GET /stream HTTP/1.1", input.readLine())
                            input.headers()
                            val response = "HTTP/1.1 200 OK\r\nContent-Length: 42\r\nConnection: close\r\n\r\nx"
                            peer.getOutputStream().write(response.toByteArray())
                            try {
                                input.read() == -1
                            } catch (_: SocketException) {
                                true
                            }
                        }
                    }
                    runtime.openSession(options).use { session ->
                        val first = session.execute(
                            """
                            const reply = await fetch('$origin/stream')
                            const reader = globalThis.reader = reply.body.getReader()
                            const first = await reader.read()
                            globalThis.pending = reader.read()
                            ;[reply.bodyUsed, first.value[0]]
                            """.trimIndent(),
                        )
                        assertEquals("[true,120]", first)
                        if (cancelReader) {
                            assertEquals("true", session.execute("await reader.cancel(); (await pending).done"))
                            assertTrue(withTimeout(5000) { disconnected.await() })
                        }
                    }
                    if (!cancelReader) assertTrue(withTimeout(5000) { disconnected.await() })
                }
            }
        }
    }

    // 等服务端收到完整请求后中断，验证实际连接断开且原会话仍可执行脚本。
    @Test
    fun abortInFlight() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val accepted = CompletableDeferred<Unit>()
            val disconnected = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    assertEquals("GET /wait HTTP/1.1", input.readLine())
                    input.headers()
                    accepted.complete(Unit)
                    try {
                        input.read() == -1
                    } catch (_: SocketException) {
                        true
                    }
                }
            }
            val options = SessionOptions(
                networkAccess = NetworkAccess(setOf(origin)),
                functions = mapOf("accepted" to {
                    accepted.await()
                    JsonNull
                }),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const controller = new AbortController()
                        const response = fetch('$origin/wait', {signal: controller.signal})
                        await host.accepted()
                        controller.abort()
                        response.catch(error => error.name)
                        """.trimIndent(),
                    )
                    assertEquals("AbortError", result)
                    assertTrue(withTimeout(5000) { disconnected.await() })
                    assertEquals("42", session.execute("await Promise.resolve(42)"))
                }
            }
        }
    }

    // 即使来源已授权，HTTPS 请求也必须拒绝不受信任的临时证书。
    @Test
    fun httpsRejectsUntrustedCertificate() = runBlocking {
        val certificate = HeldCertificate.Builder()
            .commonName("127.0.0.1")
            .addSubjectAlternativeName("127.0.0.1")
            .build()
        val identity = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val address = InetAddress.getByName("127.0.0.1")
        identity.sslContext().serverSocketFactory.createServerSocket(0, 1, address).use { server ->
            server.soTimeout = 5000
            val origin = "https://127.0.0.1:${server.localPort}"
            val rejected = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    try {
                        (peer as SSLSocket).startHandshake()
                        false
                    } catch (_: IOException) {
                        true
                    }
                }
            }
            val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val error = session.execute(
                        """
                        new Promise((resolve, reject) => {
                          const request = require('node:https').get('$origin/', () => reject(Error('Unexpected response')))
                          request.on('error', error => resolve(error.message))
                        })
                        """.trimIndent(),
                    )
                    assertTrue(error, error.contains("cert", ignoreCase = true) || error.contains("trust", ignoreCase = true))
                }
            }
            assertTrue(rejected.await())
        }
    }
}
