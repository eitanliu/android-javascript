package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException

class SocketTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val local = InetAddress.getByName("127.0.0.1")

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
