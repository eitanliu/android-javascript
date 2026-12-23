package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RuntimeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 验证同步完成值、异步返回、错误恢复、会话隔离和关闭。
    @Test
    fun sessionsAreIsolated() = runBlocking {
        val info = JavaScriptRuntime.inspect(context)
        assertTrue(info.toString(), info.sandboxSupported)
        JavaScriptRuntime.connect(context).use { runtime ->
            val first = runtime.openSession()
            first.use {
                assertEquals("42", it.evaluate("globalThis.x = 40; x + 2"))
                assertEquals("你好", it.execute("return await Promise.resolve('你好')"))
                assertEquals("42", it.execute("const n = await Promise.resolve(40)\nn + 2"))
                assertEquals("null", it.evaluate("null"))
                assertEquals("undefined", it.evaluate("void 0"))
                assertTrue(runCatching { it.evaluate("let = ;") }.isFailure)
                assertTrue(runCatching { it.evaluate("Promise.reject(new Error('no'))") }.isFailure)
                assertEquals("40", it.evaluate("x"))
                runtime.openSession().use { second ->
                    assertEquals("undefined", second.evaluate("typeof x"))
                    assertEquals("0", second.evaluate("Object.keys(host).length"))
                }
            }
            assertTrue(runCatching { first.evaluate("1") }.isFailure)
        }
    }

    // 验证真实消息端口、模块、定时器、日志和宿主异常。
    @Test
    fun bridgeAndTimers() = runBlocking {
        val log = CompletableDeferred<String>()
        val options = SessionOptions(
            modules = mapOf("lib/value.js" to "module.exports = 42"),
            functions = mapOf(
                "echo" to { args -> args.first() },
                "fail" to { error("expected") },
            ),
            onConsole = { log.complete(it) },
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    console.log('ready')
                    await require('node:timers/promises').setTimeout(10)
                    await host.echo({n: require('./lib/value')})
                    """.trimIndent(),
                )
                assertEquals("""{"n":42}""", result)
                assertEquals("ready", withTimeout(3000) { log.await() })
                assertEquals("expected", session.evaluate("host.fail().catch(e => e.message)"))
            }
        }
    }

    // 乱序结束的宿主调用按编号返回，关闭会话取消尚未结束的任务。
    @Test
    fun concurrentHostCallsAndClose() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val stopped = CompletableDeferred<Unit>()
        val options = SessionOptions(
            functions = mapOf(
                "slow" to {
                    delay(50)
                    JsonPrimitive("slow")
                },
                "fast" to { JsonPrimitive("fast") },
                "wait" to {
                    try {
                        started.complete(Unit)
                        awaitCancellation()
                    } finally {
                        stopped.complete(Unit)
                    }
                },
            ),
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                assertEquals(
                    """["slow","fast"]""",
                    session.execute("await Promise.all([host.slow(), host.fast()])"),
                )
                val waiting = async { runCatching { session.execute("host.wait()") } }
                withTimeout(3000) { started.await() }
                session.close()
                withTimeout(3000) {
                    stopped.await()
                    assertTrue(waiting.await().isFailure)
                }
            }
        }
    }

    // 验证死循环超时与主动取消只终止目标会话。
    @Test
    fun terminationReleasesIsolate() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(timeoutMillis = 1000)).use { session ->
                val error = runCatching { session.evaluate("while (true) {}") }.exceptionOrNull()
                assertTrue(error is TimeoutCancellationException)
                assertTrue(runCatching { session.evaluate("1") }.isFailure)
            }
            val started = CompletableDeferred<Unit>()
            val options = SessionOptions(functions = mapOf("started" to {
                started.complete(Unit)
                JsonPrimitive(true)
            }))
            runtime.openSession(options).use { session ->
                val task = async { session.evaluate("host.started().then(() => new Promise(() => {}))") }
                withTimeout(3000) { started.await() }
                task.cancelAndJoin()
                assertTrue(runCatching { session.evaluate("1") }.isFailure)
            }
            runtime.openSession().use { session ->
                assertEquals("42", session.evaluate("6 * 7"))
            }
        }
    }
}
