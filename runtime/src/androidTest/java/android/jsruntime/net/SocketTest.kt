package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.net.ssl.SSLSockets
import android.os.Build
import android.util.Base64
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

class SocketTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val local = InetAddress.getByName("127.0.0.1")

    // 客户端连接时接入临时证书，验证服务端实际收到该身份，且仍按原宿主信任配置校验对端。
    @Test
    fun scriptIdentityForMutualTls() = runBlocking {
        val identity = HeldCertificate.Builder().commonName("client").build()
        val serverKey = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(serverKey).addTrustedCertificate(identity.certificate).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(serverKey.certificate).build()
        val source = context.assets.open("audit/tls-identity.cjs").bufferedReader().use { it.readText() }
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val peer = async(Dispatchers.IO) {
                (server.accept() as SSLSocket).use { socket ->
                    socket.soTimeout = 5000
                    socket.needClientAuth = true
                    socket.startHandshake()
                    assertEquals(identity.certificate, socket.session.peerCertificates.first())
                    socket.outputStream.write(42)
                }
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)),
                tlsContext = client.sslContext(),
                tlsTrustManager = client.trustManager,
            )
            val options = SessionOptions(modules = mapOf("tls-identity.cjs" to source), socketAccess = access)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const identity = {
                          key: ${JsonPrimitive(identity.privateKeyPkcs8Pem())},
                          cert: ${JsonPrimitive(identity.certificatePem())}
                        }
                        const tls = require('tls')
                        const { X509Certificate } = require('crypto')
                        const roots = tls.getCACertificates()
                        require('assert').equal(roots.length, 1)
                        require('assert').equal(new X509Certificate(roots[0]).fingerprint256,
                          new X509Certificate(${JsonPrimitive(serverKey.certificatePem())}).fingerprint256)
                        const settings = { ecdhCurve: 'X25519:P-256:P-384:P-521:X25519MLKEM768' }
                        const actual = await require('./tls-identity.cjs')(${server.localPort}, settings, identity)
                        const expected = new (require('crypto').X509Certificate)(identity.cert)
                        actual === expected.fingerprint256
                        """.trimIndent(),
                    )
                    assertEquals("true", result)
                }
            }
            peer.await()
        }
    }

    // 在真实 TLS 1.2 和 1.3 连接中比较脚本与系统端的应用协议数据摘要，不输出密钥内容。
    @SdkSuppress(minSdkVersion = 31)
    @Test
    fun tlsExporterMatchesAndroidPeer() = runBlocking {
        if (Build.VERSION.SDK_INT < 31) return@runBlocking
        val cert = HeldCertificate.Builder().commonName("loopback").addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val script = context.assets.open("audit/tls-export.cjs").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
                server.soTimeout = 5000
                val access = SocketAccess(
                    endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)),
                    tlsContext = client.sslContext(),
                )
                for (version in listOf("TLSv1.2", "TLSv1.3")) {
                    val peer = async(Dispatchers.IO) {
                        (server.accept() as SSLSocket).use { socket ->
                            socket.soTimeout = 5000
                            if (SSLSockets.isSupportedSocket(socket)) SSLSockets.setUseSessionTickets(socket, true)
                            socket.enabledProtocols = arrayOf(version)
                            socket.sslParameters = socket.sslParameters.apply {
                                applicationProtocols = arrayOf("runtime-test")
                            }
                            socket.startHandshake()
                            assertEquals(version, socket.session.protocol)
                            assertEquals("runtime-test", socket.applicationProtocol)
                            val label = "EXPORTER-android-runtime-test"
                            val hash = MessageDigest.getInstance("SHA-256")
                            hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, null, 16)))
                            hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, byteArrayOf(), 24)))
                            hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, byteArrayOf(3, 5, 7), 32)))
                            socket.outputStream.write(1)
                            socket.inputStream.read()
                            Base64.encodeToString(hash.digest(), Base64.NO_WRAP)
                        }
                    }
                    val options = SessionOptions(
                        modules = mapOf("tls-export.cjs" to script),
                        memoryFileSystem = version == "TLSv1.3",
                        socketAccess = access,
                    )
                    runtime.openSession(options).use { session ->
                        val result = session.evaluate("require('./tls-export.cjs')(${server.localPort})")
                        assertTrue(peer.await() == result)
                        val again = session.evaluate("lastNegotiation")
                        val expected = if (version == "TLSv1.3") "ERR_SSL_WRONG_SSL_VERSION" else "ERR_TLS_RENEGOTIATION_UNSUPPORTED"
                        assertEquals(expected, again)
                    }
                }
            }
        }
    }

    // 同步风格 UDP 返回时地址已经就绪，首次发送可以立即收到回包。连接授权不包含组播权限。
    @Test
    fun synchronousDatagramAuthorization() = runBlocking {
        DatagramSocket(0, local).use { server ->
            server.soTimeout = 5000
            val echo = async(Dispatchers.IO) {
                val packet = DatagramPacket(ByteArray(20), 20)
                server.receive(packet)
                server.send(packet)
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.UDP)),
                datagramListeners = setOf(ListenEndpoint(0)),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const dgram = require('dgram')
                        const channel = dgram.createSocket('udp4')
                        const denied = []
                        try { channel.connectSync(1, '127.0.0.1') } catch (e) { denied.push(e.code) }
                        channel.connectSync(${server.localPort}, '127.0.0.1')
                        const received = require('events').once(channel, 'message')
                        channel.send('first')
                        const [bytes, peer] = await received
                        channel.close()
                        const bound = dgram.createSocket('udp4')
                        bound.bindSync({address: '127.0.0.1'})
                        try { bound.addMembership('239.255.42.17', '127.0.0.1') } catch (e) { denied.push(e.code) }
                        try { bound.addMembership('239.255.42.17', '192.0.2.1') } catch (e) { denied.push(e.code) }
                        bound.close()
                        ;[...denied, bytes.toString(), peer.port]
                        """.trimIndent(),
                    )
                    assertEquals("""["EACCES","EACCES","EACCES","first",${server.localPort}]""", result)
                }
            }
            echo.await()
        }
    }

    // 连接重置需要让实际对端收到复位错误，不能仅把脚本流标记为关闭。
    @Test
    fun resetAndDestroyResetsPeer() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val reset = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    try {
                        socket.getInputStream().read()
                        false
                    } catch (_: SocketException) {
                        true
                    }
                }
            }
            val access = SocketAccess(setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TCP)))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const socket = require('net').connect(${server.localPort}, '127.0.0.1')
                        const closed = require('events').once(socket, 'close')
                        await require('events').once(socket, 'connect')
                        const check = require('assert/strict')
                        check.equal(socket.remotePort, ${server.localPort})
                        check.equal(socket.remoteAddress, '127.0.0.1')
                        check.equal(socket.localFamily, 'IPv4')
                        check.ok(socket.localPort > 0)
                        check.ok(process.getActiveResourcesInfo().includes('TCPSocketWrap'))
                        socket.unref()
                        check.equal(process.getActiveResourcesInfo().includes('TCPSocketWrap'), false)
                        socket.ref().resetAndDestroy()
                        await closed
                        'ok'
                        """.trimIndent(),
                    )
                    assertEquals("ok", result)
                }
            }
            assertTrue(reset.await())
        }
    }

    // 客户端接管预留地址后保留实际源端口，目标仍需单独授权。
    @Test
    fun reservedClientRequiresAuthorizedDestination() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val accepted = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    peer.getOutputStream().write(peer.getInputStream().read() + 1)
                    peer.port
                }
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TCP)),
                boundSockets = List(2) { ListenEndpoint(0) },
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const net = require('net')
                        const events = require('events')
                        const options = { host: '127.0.0.1' }
                        const local = new net.BoundSocket(options)
                        const port = local.address().port
                        const socket = new net.Socket({ handle: local })
                        socket.connect(${server.localPort}, '127.0.0.1')
                        await events.once(socket, 'connect')
                        socket.write(Buffer.of(41))
                        const [data] = await events.once(socket, 'data')
                        socket.destroy()
                        const handle = new net.BoundSocket(options)
                        const denied = net.connect({ ...options, handle, port: 1 })
                        const [error] = await events.once(denied, 'error')
                        ;[port, data[0], error.code]
                        """.trimIndent(),
                    )
                    assertEquals("""[${accepted.await()},42,"EACCES"]""", result)
                }
            }
        }
    }

    // 预留地址在接管前不监听，接管后可双向通信。未接管的地址在会话关闭后可重用。
    @Test
    fun reservedTcpSocketOwnership() = runBlocking {
        val access = SocketAccess(boundSockets = List(2) { ListenEndpoint(0) })
        JavaScriptRuntime.connect(context).use { runtime ->
            val unused = runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.execute(
                    """
                    const net = require('net')
                    globalThis.reserved = new net.BoundSocket({ host: '127.0.0.1' })
                    globalThis.spare = new net.BoundSocket({ host: '127.0.0.1' })
                    require('assert').throws(() => new net.BoundSocket({ host: '127.0.0.1' }), { code: 'EACCES' })
                    reserved.address().port
                    """.trimIndent(),
                ).toInt()
                assertTrue(runCatching { Socket(local, port).use { } }.isFailure)
                assertEquals(
                    port.toString(),
                    session.execute(
                        """
                        globalThis.service = require('net').createServer(peer => {
                          peer.setNoDelay(true)
                          peer.on('error', () => peer.destroy())
                          peer.once('data', data => peer.end(Buffer.from([data[0] + 1])))
                        })
                        const listening = require('events').once(service, 'listening')
                        service.listen(reserved)
                        await listening
                        service.address().port
                        """.trimIndent(),
                    ),
                )
                Socket(local, port).use { client ->
                    client.soTimeout = 5000
                    client.getOutputStream().write(41)
                    assertEquals(42, client.getInputStream().read())
                }
                session.execute("await new Promise(done => service.close(done)); spare.address().port").toInt()
            }
            withTimeout(3000) {
                while (runCatching { ServerSocket(unused, 1, local).use { } }.isFailure) delay(20)
            }
        }
    }

    // 使用另一个已授权的本机地址等待收包，再连接、断开并发送，实际来源端口保持不变。
    @Test
    fun reconnectBoundDatagram() = runBlocking {
        DatagramSocket(0, local).use { server ->
            server.soTimeout = 5000
            val endpoint = ListenEndpoint(0, "127.0.0.2")
            val access = SocketAccess(
                datagramListeners = setOf(endpoint),
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.UDP)),
            )
            val echo = async(Dispatchers.IO) {
                List(3) {
                    val packet = DatagramPacket(ByteArray(64), 64)
                    server.receive(packet)
                    assertEquals(endpoint.address, packet.address)
                    server.send(packet)
                    packet.port
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access, timeoutMillis = 12000)).use { session ->
                    val result = session.execute(
                        """
                        const channel = require('dgram').createSocket('udp4')
                        const { once } = require('events')
                        const assert = require('assert/strict')
                        const port = ${server.localPort}
                        const ready = once(channel, 'listening')
                        const local = channel.bindSync({ address: '127.0.0.2' })
                        await ready
                        await require('timers/promises').setTimeout(10)
                        let denied
                        try { channel.connectSync(1, '127.0.0.1') } catch (e) { denied = e.code }
                        assert.equal(denied, 'EACCES')
                        for (let i = 0; i < 3; i++) {
                          const received = once(channel, 'message')
                          if (i !== 1) {
                            const connected = once(channel, 'connect')
                            channel.connectSync(port, '127.0.0.1')
                            await connected
                            channel.send(Buffer.of(i))
                          } else channel.send(Buffer.of(i), port, '127.0.0.1')
                          const [bytes, remote] = await received
                          assert.equal(bytes[0], i)
                          assert.equal(remote.port, port)
                          if (i !== 1) channel.disconnect()
                        }
                        await new Promise(resolve => channel.close(resolve))
                        local.port
                        """.trimIndent(),
                    ).toInt()
                    assertEquals(List(3) { result }, echo.await())
                }
            }
        }
    }

    // 首次发送按授权自动绑定，两个接收方看到同一源端口，且没有 connect 事件。
    @Test
    fun datagramSendWithoutConnect() = runBlocking {
        DatagramSocket(0, local).use { first ->
            DatagramSocket(0, local).use { second ->
                val targets = listOf(first, second)
                val access = SocketAccess(
                    datagramListeners = setOf(ListenEndpoint(0)),
                    endpoints = targets.map { SocketEndpoint("127.0.0.1", it.localPort, Transport.UDP) }.toSet(),
                )
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                        val result = session.execute(
                            """
                            const socket = require('dgram').createSocket('udp4')
                            const assert = require('assert/strict')
                            const events = []
                            socket.on('listening', () => events.push('listening'))
                            socket.on('connect', () => events.push('connect'))
                            for (const port of [${first.localPort}, ${second.localPort}]) {
                              await new Promise((resolve, reject) => {
                                socket.send('ping', port, '127.0.0.1', e => e ? reject(e) : resolve())
                              })
                            }
                            assert.deepStrictEqual(events, ['listening'])
                            assert.throws(() => socket.remoteAddress(), {code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED'})
                            const port = socket.address().port
                            await new Promise(resolve => socket.close(resolve))
                            port
                            """.trimIndent(),
                        ).toInt()
                        for (target in targets) {
                            target.soTimeout = 3000
                            val packet = DatagramPacket(ByteArray(8), 8)
                            target.receive(packet)
                            assertEquals(result, packet.port)
                            assertEquals("ping", String(packet.data, 0, packet.length))
                        }
                    }
                }
            }
        }
    }

    // UDP 回环监听与出站目标独立授权，客户端来源端口可回传，未授权端口拒绝发送。
    @Test
    fun boundUdpRequiresBothPermissions() = runBlocking {
        DatagramSocket(0, local).use { client ->
            client.soTimeout = 4000
            val access = SocketAccess(
                datagramListeners = setOf(ListenEndpoint(0)),
                endpoints = setOf(SocketEndpoint("127.0.0.1", client.localPort, Transport.UDP)),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val port = session.execute(
                        """
                        const udp = globalThis.udp = require('dgram').createSocket('udp4')
                        globalThis.response = new Promise((resolve, reject) => {
                          udp.once('message', (data, sender) => {
                            udp.send(data, sender.port, sender.address, (error, n) => error ? reject(error) : resolve(n))
                          })
                        })
                        await new Promise((resolve, reject) => {
                          udp.once('error', reject)
                          udp.bind(0, '127.0.0.1', resolve)
                        })
                        udp.address().port
                        """.trimIndent(),
                    ).toInt()
                    val bytes = "hello".toByteArray()
                    client.send(DatagramPacket(bytes, bytes.size, local, port))
                    assertEquals("5", session.execute("await response"))
                    val reply = DatagramPacket(ByteArray(10), 10)
                    client.receive(reply)
                    assertEquals(port, reply.port)
                    assertEquals("hello", String(reply.data, 0, reply.length))
                    assertEquals("EACCES", session.execute(
                        "new Promise(resolve => udp.send('x', 1, '127.0.0.1', e => resolve(e.code)))",
                    ))
                    assertEquals("undefined", session.execute("new Promise(resolve => udp.close(resolve))"))
                }
            }
        }
    }

    // 自定义解析必须同时通过主机、地址和实际服务名授权，尝试监听器内关闭时不得发起 TCP 连接。
    @Test
    fun customLookupAndCancellationRespectEndpoints() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            val host = SocketEndpoint("localhost", server.localPort, Transport.TCP)
            val ip = host.copy(host = "127.0.0.1")
            val access = SocketAccess(
                endpoints = setOf(host, ip, host.copy(transport = Transport.TLS), ip.copy(transport = Transport.TLS)),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const assert = require('node:assert/strict')
                        const port = ${server.localPort}
                        const check = (module, host, addresses, cancel) => new Promise((resolve, reject) => {
                          const events = []
                          const socket = require(module).connect({
                            port, host, autoSelectFamily: true,
                            lookup(name, settings, done) {
                              assert.equal(settings.all, true)
                              assert.equal(settings.hints, require('node:dns').ADDRCONFIG)
                              process.nextTick(done, null, addresses.map(address => ({
                                address, family: require('node:net').isIP(address)
                              })))
                            }
                          })
                          socket.on('connectionAttempt', () => {
                            events.push('attempt')
                            if (cancel) socket.destroy()
                          })
                          socket.on('connect', () => {
                            socket.destroy()
                            reject(Error('Unexpected connection'))
                          })
                          socket.on('error', error => events.push(error.code))
                          socket.on('close', failed => resolve([...events, failed]))
                        })
                        const only = ['127.0.0.1']
                        assert.deepEqual(await check('net', 'denied.invalid', only), ['EACCES', true])
                        assert.deepEqual(await check('net', 'localhost', [...only, '::1']), ['EACCES', true])
                        assert.deepEqual(await check('tls', 'localhost', only), ['EACCES', true])
                        assert.deepEqual(await check('net', 'localhost', only, true), ['attempt', false])
                        'ok'
                        """.trimIndent(),
                    )
                    assertEquals("ok", result)
                }
            }
            server.soTimeout = 250
            try {
                server.accept().use { error("Connection accepted after denial or cancellation") }
            } catch (_: SocketTimeoutException) {
                // 没有连接到达监听端口。
            }
        }
    }

    // 多地址阻止项不进入尝试列表，取消未完成的解析仍会交付第一笔写入的错误回调。
    @Test
    fun blockedCandidatesAndCancelledWrites() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            ServerSocket(server.localPort, 1, InetAddress.getByName("::1")).use { ipv6 ->
                val peer = async(Dispatchers.IO) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        assertEquals(42, socket.getInputStream().read())
                        socket.getOutputStream().write(43)
                    }
                }
                val endpoints = setOf("localhost", "::1", "127.0.0.1").map {
                    SocketEndpoint(it, server.localPort, Transport.TCP)
                }
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(SessionOptions(socketAccess = SocketAccess(endpoints.toSet()))).use { session ->
                        val result = session.execute(
                            """
                            const assert = require('node:assert/strict')
                            const net = require('node:net')
                            const { once } = require('node:events')
                            const port = ${server.localPort}
                            const blockList = new net.BlockList()
                            blockList.addAddress('::1', 'ipv6')
                            const options = {
                              host: 'localhost', port, blockList, autoSelectFamily: true,
                              lookup(name, settings, done) {
                                process.nextTick(done, null, [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }])
                              }
                            }
                            const socket = net.connect(options)
                            const errors = []
                            socket.on('connectionAttemptFailed', (ip, number, family, error) => errors.push(error.code))
                            const read = once(socket, 'data')
                            socket.write(Buffer.from([42]))
                            assert.equal((await read)[0][0], 43)
                            assert.deepEqual(errors, ['ERR_IP_BLOCKED'])
                            assert.deepEqual(socket.autoSelectFamilyAttemptedAddresses, ['127.0.0.1:' + port])
                            socket.destroy()
                            blockList.addAddress('127.0.0.1')
                            const rejected = net.connect(options)
                            const [failure] = await once(rejected, 'error')
                            assert.ok(failure instanceof AggregateError)
                            assert.deepEqual(failure.errors.map(error => error.code), ['ERR_IP_BLOCKED', 'ERR_IP_BLOCKED'])
                            assert.deepEqual(rejected.autoSelectFamilyAttemptedAddresses, [])
                            const controller = new AbortController()
                            const pending = net.connect({ host: 'localhost', port, signal: controller.signal, lookup() {} })
                            const failed = once(pending, 'error')
                            const write = new Promise(resolve => pending.write('unwritten', resolve))
                            controller.abort('stopped')
                            const [cancel] = await failed
                            assert.equal(cancel.code, 'ABORT_ERR')
                            assert.equal(cancel.cause, 'stopped')
                            assert.equal((await write).code, 'ERR_SOCKET_CLOSED_BEFORE_CONNECTION')
                            'ok'
                            """.trimIndent(),
                        )
                        assertEquals("ok", result)
                    }
                }
                peer.await()
                ipv6.soTimeout = 250
                try {
                    ipv6.accept().use { error("Blocked endpoint was contacted") }
                } catch (_: SocketTimeoutException) {
                    // 被拦截的 IPv6 候选一次也不应拨号。
                }
            }
        }
    }

    // 首个地址已建立 TCP 后对端中断 TLS，保留握手错误，不能再尝试下一个地址。
    @Test
    fun handshakeFailureIsNotAnAddressFailure() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            Socket().use { reserved ->
                reserved.bind(InetSocketAddress("::1", server.localPort))
                val addresses = listOf("127.0.0.1", "::1").map { SocketEndpoint(it, server.localPort, Transport.TLS) }
                val access = SocketAccess(
                    endpoints = addresses.toSet() + SocketEndpoint("localhost", server.localPort, Transport.TLS),
                    tlsServerNames = addresses.associateWith { setOf("localhost") },
                )
                val peer = async(Dispatchers.IO) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        assertTrue(socket.getInputStream().read() >= 0)
                    }
                }
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                        val result = session.execute(
                            """
                            const net = require('node:net')
                            const trace = []
                            const socket = require('node:tls').connect({
                              host: 'localhost', port: ${server.localPort}, autoSelectFamily: true,
                              lookup(name, options, done) {
                                process.nextTick(done, null, ['127.0.0.1', '::1'].map(address => ({
                                  address, family: net.isIP(address)
                                })))
                              }
                            })
                            socket.on('connectionAttempt', address => trace.push(address))
                            socket.on('connectionAttemptFailed', () => trace.push('failed'))
                            socket.on('error', error => trace.push(error instanceof AggregateError ? 'aggregate' : 'tls'))
                            await new Promise(resolve => socket.on('close', resolve))
                            trace
                            """.trimIndent(),
                        )
                        assertEquals("""["127.0.0.1","tls"]""", result)
                    }
                }
                peer.await()
            }
        }
    }

    // 只允许指定名字的查询和指定端口的 TCP，拒绝复用授权改连 TLS。
    @Test
    fun authorizedTcpAndDns() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val received = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    val message = peer.getInputStream().bufferedReader().readLine()
                    peer.getOutputStream().write("reply".toByteArray())
                    message
                }
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TCP)),
                lookups = setOf("localhost"),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const dns = require('dns/promises')
                        const address = await dns.lookup('localhost', { family: 4 })
                        const assert = require('node:assert/strict')
                        const { V4MAPPED, ALL } = require('node:dns')
                        const values = await dns.lookup('localhost', { all: true })
                        const native = values.filter(item => item.family === 6).map(item => item.address)
                        const mapped = values.filter(item => item.family === 4).map(item => '::ffff:' + item.address)
                        for (const hints of [V4MAPPED, V4MAPPED | ALL]) {
                          const result = await dns.lookup('localhost', { family: 6, all: true, hints })
                          const expected = hints & ALL ? native.concat(mapped) : native.length ? native : mapped
                          assert.ok(result.every(item => item.family === 6))
                          assert.deepEqual(result.map(item => item.address).sort(), expected.sort())
                        }
                        const denied = await dns.lookup('other.invalid').catch(e => e.message)
                        const deniedTls = await new Promise(resolve => {
                          const client = require('tls').connect(${server.localPort}, '127.0.0.1')
                          client.on('error', e => resolve(e.message))
                        })
                        const reply = await new Promise((resolve, reject) => {
                          const socket = require('net').createConnection(${server.localPort}, '127.0.0.1')
                          socket.on('error', reject)
                          socket.once('data', chunk => {
                            socket.destroy()
                            resolve(chunk.toString())
                          })
                          socket.setKeepAlive(true).setNoDelay().setTimeout(3000, () => reject(Error('idle')))
                          socket.write('ping\n')
                        })
                        ;[address.family, denied, deniedTls, reply]
                        """.trimIndent(),
                    )
                    assertEquals("""[4,"DNS lookup denied","Socket endpoint denied","reply"]""", result)
                }
            }
            assertEquals("ping", received.await())
        }
    }

    // 已连接 UDP 只往返同一目标，二进制消息保留原始字节与来源端口。
    @Test
    fun connectedUdp() = runBlocking {
        DatagramSocket(0, local).use { server ->
            server.soTimeout = 5000
            val serving = async(Dispatchers.IO) {
                val packet = DatagramPacket(ByteArray(64), 64)
                server.receive(packet)
                server.send(packet)
            }
            val access = SocketAccess(setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.UDP)))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        new Promise((resolve, reject) => {
                          const udp = require('node:dgram').createSocket('udp4')
                          udp.on('error', reject)
                          udp.once('message', (bytes, remote) => {
                            if (!udp.getRecvBufferSize() || !udp.getSendBufferSize()) reject(Error('Missing UDP options'))
                            udp.close(() => resolve([bytes.toString('hex'), remote.port]))
                          })
                          udp.send(Buffer.from([0, 255, 42]), ${server.localPort}, '127.0.0.1')
                        })
                        """.trimIndent(),
                    )
                    assertEquals("""["00ff2a",${server.localPort}]""", result)
                }
            }
            serving.await()
        }
    }

    // 只允许为同一端点选择预授权的域名，握手仍验证证书和域名，分块写入后读取完整响应。
    @Test
    fun tlsAuthorizedServerName() = runBlocking {
        val issuer = HeldCertificate.Builder().certificateAuthority(1).commonName("issuer").build()
        val host = "endpoint.test"
        val leaf = HeldCertificate.Builder().commonName(host).addSubjectAlternativeName(host).signedBy(issuer).build()
        val service = HandshakeCertificates.Builder().heldCertificate(leaf, issuer.certificate).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(issuer.certificate).build()
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val serving = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream()
                    val data = ByteArray(1600)
                    var offset = 0
                    while (offset < data.size) {
                        val count = input.read(data, offset, data.size - offset)
                        check(count > 0)
                        offset += count
                    }
                    socket.getOutputStream().write(if (data.all { it == 37.toByte() }) 42 else 1)
                }
            }
            val endpoint = SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)
            val access = SocketAccess(
                endpoints = setOf(endpoint),
                tlsContext = client.sslContext(),
                tlsServerNames = mapOf(endpoint to setOf(host)),
            )
            val logs = CopyOnWriteArrayList<String>()
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access, onConsole = { logs.add(it) })).use { session ->
                    val result = session.execute(
                        """
                        const tls = require('tls')
                        const { once } = require('events')
                        const options = { host: '127.0.0.1', port: ${server.localPort} }
                        const denied = tls.connect({ ...options, servername: 'unlisted.test' })
                        const [failure] = await once(denied, 'error')
                        const channel = new tls.TLSSocket()
                        channel.setServername('$host')
                        channel.enableTrace()
                        channel.disableRenegotiation()
                        channel.setMaxSendFragment(512)
                        const ready = once(channel, 'secureConnect')
                        channel.connect(options)
                        await ready
                        const certificate = channel.getPeerX509Certificate()
                        const chain = certificate.issuerCertificate
                        const received = once(channel, 'data')
                        channel.write(Buffer.alloc(1600, 37))
                        const [data] = await received
                        const state = [failure.code, channel.authorized, channel.servername, data[0],
                          channel.bytesWritten, Array.isArray(channel.getSharedSigalgs()),
                          channel.isSessionReused(), chain?.subject, chain && certificate.verify(chain.publicKey)]
                        channel.destroy()
                        state
                        """.trimIndent(),
                    )
                    assertEquals("""["EACCES",true,"endpoint.test",42,1600,true,false,"CN=issuer",true]""", result)
                    assertTrue(logs.any { it.startsWith("Sent Record") })
                    assertTrue(logs.any { it.startsWith("Received Record") })
                }
            }
            serving.await()
        }
    }

    // 仅在测试内信任临时证书，验证合法连接以及证书主机名不匹配的拒绝行为。
    @Test
    fun tlsPeerVerification() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            assertEquals("verified", tlsRequest(runtime, "127.0.0.1"))
            assertEquals("denied", tlsRequest(runtime, "other.invalid"))
        }
    }

    // 通过同一握手验证协议版本和附加 CA，脚本信任列表不能扩大 Android 宿主信任范围。
    @Test
    fun tlsContextCanOnlyNarrowHostTrust() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            assertEquals("verified", tlsRequest(runtime, "127.0.0.1", scriptTrust = true))
            assertEquals("denied", tlsRequest(runtime, "127.0.0.1", scriptTrust = false))
            assertEquals("denied", tlsRequest(runtime, "127.0.0.1", scriptTrust = true, trusted = false))
            runtime.openSession().use { session ->
                assertEquals(
                    "true",
                    session.execute(
                        """
                        const tls = require('tls')
                        const roots = tls.getCACertificates('system')
                        roots.length > 0 && roots.every(value => value.startsWith('-----BEGIN CERTIFICATE-----')) &&
                          tls.getCACertificates().length === roots.length
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    private suspend fun tlsRequest(
        runtime: JavaScriptRuntime,
        certificateHost: String,
        scriptTrust: Boolean? = null,
        trusted: Boolean = true,
    ): String = coroutineScope {
        val identity = HeldCertificate.Builder()
            .commonName(certificateHost)
            .addSubjectAlternativeName(certificateHost)
            .build()
        val service = HandshakeCertificates.Builder().heldCertificate(identity).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(identity.certificate).build()
        val authority = when (scriptTrust) {
            null -> null
            true -> identity.certificatePem()
            false -> HeldCertificate.Builder().commonName("unrelated.test").build().certificatePem()
        }
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val serving = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    try {
                        (peer as SSLSocket).startHandshake()
                        if (peer.getInputStream().read() == 42) peer.getOutputStream().write(42)
                    } catch (error: IOException) {
                        if (certificateHost == "127.0.0.1" && trusted && scriptTrust != false) throw error
                    }
                }
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)),
                tlsContext = if (trusted) client.sslContext() else SSLContext.getDefault(),
            )
            val result = runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                session.execute(
                    """
                    const tls = require('tls')
                    const authority = ${JsonPrimitive(authority)}
                    if (authority) tls.setDefaultCACertificates([authority])
                    const secureContext = tls.createSecureContext({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
                    new Promise(resolve => {
                      const client = tls.connect({ port: ${server.localPort}, host: '127.0.0.1', secureContext }, () => {
                        client.write(Buffer.from([42]))
                      })
                      client.once('error', () => resolve('denied'))
                      client.once('data', chunk => {
                        try {
                          const certificate = client.getPeerX509Certificate()
                          const valid = client.authorized && chunk[0] === 42 &&
                            client.getProtocol() === 'TLSv1.2' && client.getCipher().name &&
                            client.getPeerCertificate().raw.length > 0 && certificate.checkIP('127.0.0.1') &&
                            require('tls').checkServerIdentity('127.0.0.1', certificate) === undefined &&
                            require('tls').checkServerIdentity('other.invalid', certificate)?.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
                          resolve(valid ? 'verified' : 'unexpected')
                        } catch (error) {
                          resolve(error.message)
                        } finally {
                          client.destroy()
                        }
                      })
                    })
                    """.trimIndent(),
                )
            }
            serving.await()
            result
        }
    }

    // 会话关闭必须回收已建立的空闲连接。
    @Test
    fun closeReleasesTcp() = runBlocking {
        ServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val access = SocketAccess(setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TCP)))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    session.execute(
                        """
                        new Promise((resolve, reject) => {
                          const client = require('net').connect(${server.localPort}, '127.0.0.1', resolve)
                          client.on('error', reject)
                        })
                        """.trimIndent(),
                    )
                }
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    assertTrue(peer.getInputStream().read() == -1)
                }
            }
        }
    }
}
