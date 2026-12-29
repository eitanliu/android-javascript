package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.system.ErrnoException
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.BindException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicInteger

class DnsTest {
    // 确定性模拟首次配对冲突，两端资源都要先释放。查询阶段即使错误码相同也不能重放。
    @Test
    fun releasePairBeforeRetryingBind() = runBlocking(Dispatchers.IO) {
        val host = InetAddress.getByName("127.0.0.1")
        val busy = BindException().apply { initCause(ErrnoException("bind", OsConstants.EADDRINUSE)) }
        val denied = BindException().apply { initCause(ErrnoException("bind", OsConstants.EACCES)) }
        val candidates = mutableListOf<Pair<ServerSocket, DatagramSocket>>()
        var queries = 0
        val failure = runCatching {
            withDnsPair(host, bindUdp = { udp, tcp ->
                assertTrue(candidates.all { (server, socket) -> server.isClosed && socket.isClosed })
                candidates.add(tcp to udp)
                if (candidates.size == 1) throw busy
            }) { _, _ ->
                queries++
                assertEquals(1, queries)
                throw busy
            }
        }
        assertSame(busy, failure.exceptionOrNull())
        assertEquals(1, queries)
        assertEquals(2, candidates.size)
        val rejected = runCatching {
            withDnsPair(host, bindUdp = { udp, tcp ->
                candidates.add(tcp to udp)
                throw denied
            }) { _, _ -> error("Unexpected query") }
        }
        assertSame(denied, rejected.exceptionOrNull())
        assertEquals(3, candidates.size)
        assertTrue(candidates.all { (server, socket) -> server.isClosed && socket.isClosed })
    }

    // 真实回环 DNS 覆盖 UDP、截断后同端口 TCP、无记录、超时重试和主动取消。
    @Test
    fun queryNetworkResolver() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val script = context.assets.open("audit/dns-wire.cjs").bufferedReader().use { it.readText() }
        val host = InetAddress.getByName("127.0.0.1")
        fun label(query: ByteArray) = String(query, 13, query[12].toInt(), Charsets.US_ASCII)
        fun answer(query: ByteArray): ByteArray {
            val header = query.copyOf()
            header[2] = 0x81.toByte()
            header[3] = 0x80.toByte()
            header[7] = 1
            return header + byteArrayOf(0xc0.toByte(), 12, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 192.toByte(), 0, 2, 42)
        }
        ServerSocket(0, 1, host).use { server ->
            server.soTimeout = 6000
            DatagramSocket(server.localPort, host).use { socket ->
                socket.soTimeout = 6000
                val datagrams = async(Dispatchers.IO) {
                    List(5) {
                        val packet = DatagramPacket(ByteArray(512), 512)
                        socket.receive(packet)
                        val query = packet.data.copyOf(packet.length)
                        val key = label(query)
                        val response = when (key) {
                            "example" -> query.apply { this[2] = 0x83.toByte() }
                            "second" -> answer(query)
                            "missing" -> query.apply {
                                this[2] = 0x81.toByte()
                                this[3] = 0x83.toByte()
                            }
                            else -> null
                        }
                        if (response != null) socket.send(DatagramPacket(response, response.size, packet.socketAddress))
                        key
                    }
                }
                val retry = async(Dispatchers.IO) {
                    server.accept().use { peer ->
                        peer.soTimeout = 5000
                        val input = DataInputStream(peer.getInputStream())
                        val query = ByteArray(input.readUnsignedShort()).also(input::readFully)
                        val response = answer(query)
                        DataOutputStream(peer.getOutputStream()).apply {
                            writeShort(response.size)
                            write(response)
                            flush()
                        }
                        label(query)
                    }
                }
                val resolver = DnsServer(host, server.localPort, host)
                val options = SessionOptions(
                    modules = mapOf("dns-wire.cjs" to script),
                    timeoutMillis = 12000,
                    socketAccess = SocketAccess(
                        lookups = setOf("example.test", "second.test", "missing.test", "timeout.test", "cancel.test"),
                        dnsServers = mapOf(resolver.name to resolver),
                    ),
                )
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(options).use { session ->
                        assertEquals(resolver.name, session.evaluate("require('node:dns').getServers()[0]"))
                        assertEquals("ok", session.evaluate("require('./dns-wire.cjs')('${resolver.name}')"))
                    }
                }
                assertEquals("example", retry.await())
                assertEquals(listOf("example", "second", "missing", "timeout", "timeout"), datagrams.await())
            }
        }
    }

    // 验证双栈解析器按服务器地址族选取来源，只接受明确授权的组合。
    @Test
    fun sourceAddressSelectsAuthorizedResolver() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val calls = AtomicInteger()
        val access = SocketAccess(
            lookups = setOf("example.test"),
            dnsRoutes = mapOf(
                DnsRoute("::1", "[2001:db8::10]:5353") to DnsRecords { _, type ->
                    calls.incrementAndGet()
                    context.assets.open("audit/dns-$type.bin").use { it.readBytes() }
                },
            ),
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val result = session.execute(
                    """
                    const dns = require('dns/promises')
                    const r = new dns.Resolver()
                    r.setLocalAddress('127.0.0.1', '::1')
                    r.setServers(['[2001:db8::10]:5353'])
                    const first = await r.resolve4('example.test')
                    r.setLocalAddress('127.0.0.1', '2001:db8::20')
                    const error = await r.resolve4('example.test').catch(e => e.code)
                    ;[first[0], error]
                    """.trimIndent(),
                )
                assertEquals("""["192.0.2.42","EACCES"]""", result)
                assertEquals(1, calls.get())
            }
        }
    }

    // 仅在已授权的解析器间重试。未知地址和域名不得回落到系统网络。
    @Test
    fun namedResolversStayScoped() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val calls = mutableListOf<String>()
        val access = SocketAccess(
            lookups = setOf("example.test"),
            dnsServers = mapOf(
                "192.0.2.1" to DnsRecords { _, _ ->
                    calls.add("primary")
                    error("ESERVFAIL")
                },
                "[2001:db8::1]:5353" to DnsRecords { _, type ->
                    calls.add("secondary")
                    context.assets.open("audit/dns-$type.bin").use { it.readBytes() }
                },
            ),
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(socketAccess = access)
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const check = require('assert/strict')
                    const dns = require('dns')
                    const resolver = new dns.promises.Resolver()
                    check.deepStrictEqual(await resolver.resolve4('example.test'), ['192.0.2.42'])
                    dns.setServers(['[2001:db8::1]:5353'])
                    check.deepStrictEqual(await dns.promises.resolve4('example.test'), ['192.0.2.42'])
                    await check.rejects(dns.promises.resolve4('private.test'), { code: 'EACCES' })
                    dns.setServers(['192.0.2.99'])
                    await check.rejects(dns.promises.resolve4('example.test'), { code: 'EACCES' })
                    check.equal(resolver.getServers().length, 2)
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
            runtime.openSession(options).use { session ->
                assertEquals("192.0.2.1", session.evaluate("require('dns').getServers()[0]"))
            }
        }
        assertEquals(listOf("primary", "secondary", "secondary"), calls)
    }

    // 在本地使用标准 DNS 报文验证记录类型、TTL、授权拒绝和取消，避免依赖公网结果。
    @Test
    fun recordsAndCancellation() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val queries = AtomicInteger()
        val access = SocketAccess(
            lookups = setOf("example.test"),
            records = DnsRecords { name, type ->
                check(name == "example.test")
                queries.incrementAndGet()
                if (type == 2) awaitCancellation()
                context.assets.open("audit/dns-$type.bin").use { it.readBytes() }
            },
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                assertEquals(
                    "ok",
                    session.execute(
                        """
                        const check = require('assert/strict')
                        const dns = require('dns/promises')
                        const name = 'example.test'
                        const resolver = new dns.Resolver()
                        await check.rejects(resolver.resolveMx('unlisted.test'), /denied/)
                        check.deepEqual(await resolver.resolve4(name, {ttl: true}), [{address:'192.0.2.42', ttl:30}])
                        check.deepEqual(await dns.resolveMx(name), [{exchange:'mail.example.test', priority:10, type:'MX'}])
                        check.deepEqual(await dns.resolveTxt(name), [['one','two']])
                        check.deepEqual(await new Promise((resolve, reject) => {
                          require('node:dns').resolveSrv(name, (err, data) => err ? reject(err) : resolve(data))
                        }), [{name:'app.example.test', port:443, priority:1, weight:2, type:'SRV'}])
                        check.equal((await dns.resolveSoa(name)).nsname, 'ns.example.test')
                        check.equal((await dns.resolveAny(name)).length, 5)
                        const task = resolver.resolveNs(name)
                        resolver.cancel()
                        await check.rejects(task, {code:'ECANCELLED'})
                        'ok'
                        """.trimIndent(),
                    ),
                )
                check(queries.get() in 6..7)
            }
        }
    }
}
