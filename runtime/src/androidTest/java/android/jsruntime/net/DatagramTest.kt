package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress

class DatagramTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val local = InetAddress.getByName("127.0.0.1")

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
}
