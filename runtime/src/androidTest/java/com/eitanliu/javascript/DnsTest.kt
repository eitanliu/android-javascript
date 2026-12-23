package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class DnsTest {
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
                        check.deepEqual(await dns.resolveMx(name), [{priority:10, exchange:'mail.example.test'}])
                        check.deepEqual(await dns.resolveTxt(name), [['one','two']])
                        check.deepEqual(await new Promise((resolve, reject) => {
                          require('node:dns').resolveSrv(name, (err, data) => err ? reject(err) : resolve(data))
                        }), [{name:'app.example.test', port:443, priority:1, weight:2}])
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
