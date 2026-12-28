package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.net.ssl.SSLSockets
import android.os.Build
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.DataInputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket

class ServerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val local = InetAddress.getByName("127.0.0.1")

    // 已知长度的 ASCII 测试报文读到帧边界即返回，不能把连接终止当作分块响应的结束标志。
    private fun BufferedReader.readFrame(count: Int): String = buildString(count) {
        repeat(count) {
            val next = this@readFrame.read()
            check(next >= 0) { "Unexpected HTTP EOF" }
            append(next.toChar())
        }
    }

    private fun credentials(vararg names: String): Pair<HandshakeCertificates, HandshakeCertificates> {
        val identity = HeldCertificate.Builder()
            .commonName("127.0.0.1")
            .addSubjectAlternativeName("127.0.0.1")
            .apply { names.forEach { addSubjectAlternativeName(it) } }
            .build()
        val server = HandshakeCertificates.Builder().heldCertificate(identity).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(identity.certificate).build()
        return server to client
    }

    private fun connect(port: Int, client: HandshakeCertificates?, alpn: String? = null): Socket {
        val socket = Socket()
        socket.soTimeout = 5000
        socket.connect(InetSocketAddress(local, port), 3000)
        if (client == null) return socket
        val secure = client.sslSocketFactory().createSocket(socket, "127.0.0.1", port, true) as SSLSocket
        secure.sslParameters = secure.sslParameters.apply {
            endpointIdentificationAlgorithm = "HTTPS"
            if (Build.VERSION.SDK_INT >= 29 && alpn != null) applicationProtocols = arrayOf(alpn)
        }
        secure.startHandshake()
        return secure
    }

    private suspend fun JavaScriptSession.startServer(name: String, handler: String): Int =
        execute(
            """
            const api = require('node:$name')
            const server = globalThis.server = api.createServer($handler)
            await new Promise((resolve, reject) => {
              server.once('error', reject)
              server.listen(0, '127.0.0.1', resolve)
            })
            server.address().port
            """.trimIndent(),
        ).toInt()

    private suspend fun JavaScriptSession.stopServer() {
        assertEquals(
            """[false,null]""",
            execute(
                """
                await new Promise((resolve, reject) => {
                  server.close(error => error ? reject(error) : resolve())
                })
                ;[server.listening, server.address()]
                """.trimIndent(),
            ),
        )
    }

    // 用实际 ClientHello 选择连接身份，核对 SNI、ALPN、按名称选择证书与恢复默认身份。
    @SdkSuppress(minSdkVersion = 29)
    @Test
    fun selectCertificateBeforeHandshake() = runBlocking {
        if (Build.VERSION.SDK_INT < 29) return@runBlocking
        val default = HeldCertificate.Builder().addSubjectAlternativeName("default.test").build()
        val selected = HeldCertificate.Builder()
            .addSubjectAlternativeName("choose.test")
            .addSubjectAlternativeName("name.test")
            .addSubjectAlternativeName("other.test")
            .build()
        val service = HandshakeCertificates.Builder().heldCertificate(default).build()
        val client = HandshakeCertificates.Builder()
            .addTrustedCertificate(default.certificate)
            .addTrustedCertificate(selected.certificate)
            .build()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                session.execute(
                    """
                    globalThis.choice = require('tls').createSecureContext({
                      key: ${JsonPrimitive(selected.privateKeyPkcs8Pem())},
                      cert: ${JsonPrimitive(selected.certificatePem())}
                    })
                    'ready'
                    """.trimIndent(),
                )
                val port = session.startServer(
                    "tls",
                    """
                    { ALPNCallback({ servername, protocols }) {
                      if (servername === 'choose.test') this.setKeyCert(choice)
                      return protocols.at(-1)
                    } }, socket => socket.end('ok')
                    """.trimIndent(),
                )
                fun checkPeer(name: String, expected: HeldCertificate) {
                    val secure = client.sslSocketFactory().createSocket("127.0.0.1", port) as SSLSocket
                    secure.use { socket ->
                        socket.soTimeout = 5000
                        socket.sslParameters = socket.sslParameters.apply {
                            endpointIdentificationAlgorithm = "HTTPS"
                            applicationProtocols = arrayOf("one", "two")
                            serverNames = listOf(SNIHostName(name))
                        }
                        socket.startHandshake()
                        assertEquals("two", socket.applicationProtocol)
                        assertEquals(expected.certificate, socket.session.peerCertificates.first())
                        assertEquals("ok", socket.inputStream.bufferedReader().readText())
                    }
                }
                checkPeer("choose.test", selected)
                session.execute("server.addContext('name.test', choice)")
                checkPeer("name.test", selected)
                session.execute("server.setSecureContext(choice)")
                checkPeer("other.test", selected)
                session.execute("server.setSecureContext({})")
                checkPeer("default.test", default)
                session.stopServer()
            }
        }
    }

    // 默认、仅出站、不同主机或端口、明文与 TLS 不匹配时均拒绝监听。
    @Test
    fun listenPermissions() = runBlocking {
        assertEquals("0.0.0.0", ListenEndpoint(0, "0.0.0.0").address.hostAddress)
        assertTrue(runCatching { ListenEndpoint(0, "not-a-numeric-address") }.isFailure)
        val outbound = SocketAccess(endpoints = setOf(SocketEndpoint("127.0.0.1", 8080, Transport.TCP)))
        val inbound = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            for (access in listOf(null, outbound, inbound)) {
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        async function denied(name, port, host) {
                          const server = require(name).createServer()
                          const code = await new Promise(resolve => {
                            server.once('error', error => resolve(error.code))
                            server.listen(port, host, () => server.close(() => resolve('allowed')))
                          })
                          return code === 'EACCES' && !server.listening && server.address() === null
                        }
                        await Promise.all([
                          denied('net', 8080, '127.0.0.1'),
                          denied('http', 0, '0.0.0.0'),
                          denied('tls', 0, '127.0.0.1'),
                          denied('https', 0, '127.0.0.1')
                        ])
                        """.trimIndent(),
                    )
                    assertEquals("[true,true,true,true]", result)
                }
            }
        }
    }

    // 入站地址命中动态列表时直接关闭，不交付连接或 drop。移除规则后同一监听器继续服务。
    @Test
    fun blockListFiltersPeersBeforeDelivery() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.execute(
                    """
                    const net = require('node:net')
                    const list = new net.BlockList()
                    const events = globalThis.peerEvents = []
                    const server = globalThis.server = net.createServer({ blockList: list }, socket => {
                      events.push(['connection', socket.blockList === undefined])
                      socket.end(Buffer.from([42]))
                    })
                    server.on('drop', () => events.push('drop'))
                    server.listen(0, '127.0.0.1')
                    await require('node:events').once(server, 'listening')
                    list.addAddress('127.0.0.1')
                    server.address().port
                    """.trimIndent(),
                ).toInt()
                connect(port, null).use { socket -> assertEquals(-1, socket.getInputStream().read()) }
                val state = session.execute(
                    """
                    const count = await new Promise(resolve => server.getConnections((error, value) => resolve(value)))
                    server.blockList.clear()
                    ;[count, peerEvents]
                    """.trimIndent(),
                )
                assertEquals("[0,[]]", state)
                connect(port, null).use { socket -> assertEquals(42, socket.getInputStream().read()) }
                session.stopServer()
                assertEquals("""[["connection",true]]""", session.execute("peerEvents"))
            }
        }
    }

    // 绑定另一个明确授权的本地地址，普通监听和预留 TCP 都返回真实端点，默认地址不能替代授权。
    @Test
    fun explicitListenAddress() = runBlocking {
        val host = "127.0.0.2"
        val endpoint = ListenEndpoint(0, host)
        val access = SocketAccess(listeners = setOf(endpoint), boundSockets = listOf(endpoint))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access, timeoutMillis = 10000)).use { session ->
                for (handle in listOf(false, true)) {
                    val port = session.execute(
                        """
                        const net = require('node:net')
                        const config = { host: '$host', port: 0 }
                        const options = $handle ? new net.BoundSocket(config) : config
                        const server = globalThis.server = net.createServer(peer => {
                          peer.end(Buffer.from(peer.localAddress))
                        })
                        const listening = require('events').once(server, 'listening')
                        server.listen(options)
                        await listening
                        require('assert').equal(server.address().address, '$host')
                        server.address().port
                        """.trimIndent(),
                    ).toInt()
                    Socket(endpoint.address, port).use { socket ->
                        socket.soTimeout = 5000
                        assertEquals(host, socket.getInputStream().bufferedReader().readText())
                    }
                    session.stopServer()
                }
                val denied = session.execute(
                    """
                    const other = require('net').createServer()
                    const failed = require('events').once(other, 'error')
                    other.listen(0, '127.0.0.1')
                    ;(await failed)[0].code
                    """.trimIndent(),
                )
                assertEquals("EACCES", denied)
            }
        }
    }

    // 回环 TLS 服务端可在握手监听器内按当前连接导出数据，客户端独立计算后核对摘要。
    @SdkSuppress(minSdkVersion = 31)
    @Test
    fun tlsListenerExportsConnectionData() = runBlocking {
        if (Build.VERSION.SDK_INT < 31) return@runBlocking
        val (service, client) = credentials()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "tls",
                    """
                    { ALPNProtocols: ['runtime-test'] }, socket => {
                      if (socket.alpnProtocol !== 'runtime-test') return socket.destroy()
                      if (socket.getEphemeralKeyInfo() !== null || socket.getTLSTicket() !== undefined) return socket.destroy()
                      const value = socket.exportKeyingMaterial(32, 'EXPORTER-runtime-server', Buffer.of(1, 2))
                      socket.end(require('crypto').createHash('sha256').update(value).digest())
                    }
                    """.trimIndent(),
                )
                (connect(port, client, "runtime-test") as SSLSocket).use { socket ->
                    assertEquals("runtime-test", socket.applicationProtocol)
                    val label = "EXPORTER-runtime-server"
                    val value = checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, byteArrayOf(1, 2), 32))
                    val digest = MessageDigest.getInstance("SHA-256").digest(value)
                    val reply = ByteArray(digest.size)
                    DataInputStream(socket.inputStream).readFully(reply)
                    assertTrue(MessageDigest.isEqual(digest, reply))
                }
                session.stopServer()
            }
        }
    }

    // TCP 与 TLS 使用真实回环连接，检查接受的套接字、二进制回显及服务关闭。
    @Test
    fun tcpAndTlsEcho() = runBlocking {
        val (service, client) = credentials()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0), ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                for (name in listOf("net", "tls")) {
                    val secure = name == "tls"
                    val port = session.startServer(
                        name,
                        """
                        socket => {
                          globalThis.accepted = [socket.encrypted === $secure, socket.remoteFamily, socket.localPort]
                          socket.once('data', data => socket.end(data))
                        }
                        """.trimIndent(),
                    )
                    assertTrue(port > 0)
                    assertEquals("true", session.evaluate("server.listening"))
                    assertEquals("ERR_SERVER_ALREADY_LISTEN", session.execute(
                        "try { server.listen(0) } catch (e) { return e.code }",
                    ))
                    connect(port, if (secure) client else null).use { peer ->
                        val data = byteArrayOf(42, 0, -1)
                        peer.getOutputStream().write(data)
                        assertTrue(data.contentEquals(peer.getInputStream().readBytes()))
                    }
                    assertEquals("""[true,"IPv4",$port]""", session.evaluate("accepted"))
                    session.stopServer()
                }
            }
        }
    }

    // HTTP 和 HTTPS 都能读取客户端路径、请求头、二进制分块及响应状态。
    @Test
    fun httpAndHttpsRequests() = runBlocking {
        val (service, client) = credentials()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0), ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                for (name in listOf("http", "https")) {
                    val port = session.startServer(
                        name,
                        """
                        async (req, res) => {
                          const body = await require('stream/consumers').buffer(req)
                          res.writeHead(201, {
                            'X-Reply': req.headers['x-request'],
                            'X-Trailer': req.trailers['x-extra'],
                            'X-Repeat': req.headersDistinct['x-repeat'].join('-')
                          })
                          res.write(req.method + ' ' + req.url + ' ')
                          res.end(body.toString('hex'))
                        }
                        """.trimIndent(),
                    )
                    connect(port, if (name == "https") client else null).use { peer ->
                        val output = peer.getOutputStream()
                        output.write("POST /echo?q=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX-Request: test\r\n".toByteArray())
                        output.write("X-Repeat: a\r\nX-Repeat: b\r\nTransfer-Encoding: chunked\r\nTrailer: X-Extra\r\n\r\n2\r\n".toByteArray())
                        output.write(byteArrayOf(0, -1))
                        output.write("\r\n1\r\n*\r\n0\r\nX-Extra: done\r\n\r\n".toByteArray())
                        val response = peer.getInputStream().bufferedReader().readText()
                        assertTrue(response, response.startsWith("HTTP/1.1 201 Created\r\n"))
                        assertTrue(response, response.contains("x-reply: test\r\n", ignoreCase = true))
                        assertTrue(response, response.contains("x-trailer: done\r\n", ignoreCase = true))
                        assertTrue(response, response.contains("x-repeat: a-b\r\n", ignoreCase = true))
                        assertTrue(response.contains("transfer-encoding: chunked\r\n", ignoreCase = true))
                        val prefix = "POST /echo?q=1 "
                        val expected = "${prefix.length.toString(16)}\r\n$prefix\r\n6\r\n00ff2a\r\n0\r\n\r\n"
                        assertEquals(expected, response.substringAfter("\r\n\r\n"))
                    }
                    session.stopServer()
                }
            }
        }
    }

    // 已监听的服务在下一次握手应用新协议限制，按 SNI 选择附加校验条件。
    @Test
    fun serverContextOnNewConnections() = runBlocking {
        val (service, client) = credentials("match.test", "blocked.test")
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "tls",
                    "peer => { peer.on('error', () => peer.destroy()); peer.end(peer.getProtocol() + '/' + peer.servername) }",
                )
                session.execute(
                    """
                    server.setSecureContext({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
                    server.addContext('match.test', { minVersion: 'TLSv1.2' })
                    server.addContext('blocked.test', { minVersion: 'TLSv1.3' })
                    globalThis.policyResult = new Promise(done => server.once('tlsClientError', failure => done(failure.code)))
                    'registered'
                    """.trimIndent(),
                )
                fun request(name: String): String {
                    val raw = Socket(local, port)
                    return (client.sslSocketFactory().createSocket(raw, name, port, true) as SSLSocket).use { socket ->
                        socket.soTimeout = 5000
                        socket.sslParameters = socket.sslParameters.apply {
                            serverNames = listOf(SNIHostName(name))
                            endpointIdentificationAlgorithm = "HTTPS"
                        }
                        socket.startHandshake()
                        socket.getInputStream().bufferedReader().readText()
                    }
                }
                assertEquals("TLSv1.2/match.test", request("match.test"))
                assertEquals("", request("blocked.test"))
                assertEquals("ERR_TLS_INVALID_PROTOCOL_VERSION", session.evaluate("policyResult"))
                session.stopServer()
            }
        }
    }

    // 固定端口冲突应报告地址占用，宿主关闭会话后相同端口可再次使用。
    @Test
    fun conflictAndRelease() = runBlocking {
        val occupied = ServerSocket(0, 1, local)
        val port = occupied.localPort
        val access = SocketAccess(listeners = setOf(ListenEndpoint(port)))
        occupied.use {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    assertEquals("EADDRINUSE", session.execute(
                        """
                        const listener = globalThis.listener = new (require('net').Server)()
                        new Promise(resolve => {
                          listener.once('error', error => resolve(error.code))
                          listener.listen($port, '127.0.0.1')
                        })
                        """.trimIndent(),
                    ))
                    occupied.close()
                    assertEquals("true", session.execute(
                        """
                        await new Promise(resolve => listener.listen($port, '127.0.0.1', resolve))
                        listener.listening
                        """.trimIndent(),
                    ))
                }
            }
        }
        ServerSocket(port, 1, local).use { rebound ->
            assertFalse(rebound.isClosed)
        }
    }

    // close 停止接收但保留已连接客户端，待其退出再通知关闭；同一对象可重新监听。
    @Test
    fun closeDrainsAcceptedConnections() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer("net", "socket => { globalThis.peer = socket }")
                connect(port, null).use { client ->
                    val state = session.execute(
                        """
                        if (!globalThis.peer) await require('events').once(server, 'connection')
                        globalThis.closed = false
                        globalThis.stopped = new Promise(resolve => server.close(() => {
                          globalThis.closed = true
                          resolve()
                        }))
                        const count = await new Promise(resolve => server.getConnections((err, n) => resolve(n)))
                        ;[server.listening, server.address(), closed, count]
                        """.trimIndent(),
                    )
                    assertEquals("[false,null,false,1]", state)
                    session.execute("peer.end('live'); void 0")
                    assertEquals("live", client.getInputStream().bufferedReader().readText())
                }
                assertEquals("true", session.execute("await stopped; closed"))
                assertEquals("IPv4", session.execute(
                    """
                    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
                    server.address().family
                    """.trimIndent(),
                ))
                session.stopServer()
            }
        }
    }

    // 监听可由取消信号关闭，重新绑定同一对象时只触发当前轮的回调。
    @Test
    fun abortAndRelisten() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                assertEquals(
                    """["listen","close","listen","close"]""",
                    session.execute(
                        """
                        const server = require('net').createServer()
                        const events = []
                        const controller = new AbortController()
                        server.on('listening', () => events.push('listen'))
                        server.on('close', () => events.push('close'))
                        await new Promise(resolve => server.listen({
                          signal: controller.signal, port: 0, host: '127.0.0.1'
                        }, resolve))
                        controller.abort()
                        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
                        await new Promise(resolve => server.close(resolve))
                        events
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    // 不显式发头时，第一次 write 也必须在 end 前将正文交给真实客户端。
    @Test
    fun firstWriteFlushes() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    """
                    (req, res) => {
                      res.write('first')
                      globalThis.finishResponse = () => res.end('last')
                    }
                    """.trimIndent(),
                )
                connect(port, null).use { peer ->
                    peer.soTimeout = 5000
                    peer.getOutputStream().write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".toByteArray())
                    val input = peer.getInputStream().bufferedReader()
                    val lines = generateSequence(input::readLine).takeWhile { it.isNotEmpty() }.toList()
                    assertTrue(lines.any { it.equals("transfer-encoding: chunked", ignoreCase = true) })
                    assertEquals("5", input.readLine())
                    assertEquals("first", input.readLine())
                    session.execute("finishResponse(); true")
                    val expected = "4\r\nlast\r\n0\r\n\r\n"
                    assertEquals(expected, input.readFrame(expected.length))
                }
                session.stopServer()
            }
        }
    }

    // 只有客户端已经读到提前发出的响应头后，脚本才能继续写入分块正文与尾部字段。
    @Test
    fun flushHeadersAndTrailers() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    """
                    async (req, res) => {
                      res.setHeader('Trailer', 'X-Count')
                      res.flushHeaders()
                      await new Promise(resolve => { globalThis.resumeBody = resolve })
                      res.write('abc')
                      res.addTrailers({ 'X-Count': '4' })
                      res.end('d')
                    }
                    """.trimIndent(),
                )
                connect(port, null).use { peer ->
                    peer.getOutputStream().write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".toByteArray())
                    val input = peer.getInputStream().bufferedReader()
                    assertEquals("HTTP/1.1 200 OK", input.readLine())
                    val headers = generateSequence { input.readLine()?.takeUnless { it.isEmpty() } }.toList()
                    assertTrue(headers.any { it.equals("transfer-encoding: chunked", ignoreCase = true) })
                    assertFalse(headers.any { it.startsWith("content-length:", ignoreCase = true) })
                    session.evaluate("resumeBody()")
                    val expected = "3\r\nabc\r\n1\r\nd\r\n0\r\nX-Count: 4\r\n\r\n"
                    assertEquals(expected, input.readFrame(expected.length))
                }
                session.stopServer()
            }
        }
    }

    // 一个获准的回环连接连续响应两个请求，按长度读取正文，空闲超时后由服务器发出 EOF。
    @Test
    fun httpConnectionReuseAndTimeout() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    "{ keepAliveTimeout: 750, keepAliveTimeoutBuffer: 250 }, (req, res) => res.end(req.url)",
                )
                try {
                    connect(port, null).use { peer ->
                        val input = peer.getInputStream().bufferedReader()
                        for (path in listOf("/first", "/second")) {
                            val request = "GET $path HTTP/1.1\r\nHost: localhost\r\n\r\n"
                            peer.getOutputStream().write(request.toByteArray())
                            assertEquals("HTTP/1.1 200 OK", input.readLine())
                            val headers = generateSequence(input::readLine).takeWhile { it.isNotEmpty() }.toList()
                            assertTrue(headers.any { it.equals("connection: keep-alive", ignoreCase = true) })
                            assertTrue(headers.any { it.equals("content-length: ${path.length}", ignoreCase = true) })
                            assertEquals(path, input.readFrame(path.length))
                        }
                        assertEquals(-1, input.read())
                    }
                } finally {
                    session.stopServer()
                }
            }
        }
    }

    // HTTP 头部和主体分开处理，HEAD 不返回正文且保留原始内容长度。
    @Test
    fun httpHeadAndLargeBodies() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    """
                    { maxHeaderSize: 65536 }, async (req, res) => {
                      res.setHeader('X-Method', req.method)
                      if (req.url === '/length') res.setHeader('Content-Length', Buffer.byteLength('你好'))
                      if (req.method === 'POST') res.end(await require('stream/consumers').buffer(req))
                      else res.end('你好')
                    }
                    """.trimIndent(),
                )
                fun request(headers: String, body: String = ""): String = connect(port, null).use { socket ->
                    socket.getOutputStream().write((headers + "\r\nConnection: close\r\n\r\n" + body).toByteArray())
                    socket.getInputStream().bufferedReader().readText()
                }
                val head = request("HEAD / HTTP/1.1\r\nHost: localhost")
                assertTrue(head, head.startsWith("HTTP/1.1 200 "))
                assertFalse(head, head.contains("content-length:", ignoreCase = true))
                assertEquals("", head.substringAfter("\r\n\r\n"))
                val explicit = request("HEAD /length HTTP/1.1\r\nHost: localhost")
                assertTrue(explicit, explicit.contains("content-length: 6\r\n", ignoreCase = true))
                assertEquals("", explicit.substringAfter("\r\n\r\n"))
                val data = "x".repeat(1024 * 1024) + "!"
                val headers = "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${data.length}\r\nX-Long: " + "a".repeat(20000)
                val large = request(headers, data)
                assertTrue(large.startsWith("HTTP/1.1 200 "))
                assertTrue(data == large.substringAfter("\r\n\r\n"))
                val normal = request("GET / HTTP/1.1\r\nHost: localhost")
                assertTrue(normal, normal.contains("content-length: 6\r\n", ignoreCase = true))
                assertEquals("你好", normal.substringAfter("\r\n\r\n"))
                session.stopServer()
            }
        }
    }
}
