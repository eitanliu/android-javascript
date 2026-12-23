package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class DnsTest {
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
