package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ServerFixture.connect
import android.jsruntime.net.ServerFixture.local
import android.jsruntime.net.ServerFixture.startServer
import android.jsruntime.net.ServerFixture.stopServer
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ServerSocket
import java.net.Socket

class ServerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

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
}
