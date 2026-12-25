package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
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

    // 即使知道另一会话的对象 URL 也不能读取或撤销，两个会话均不授予网络权限。
    @Test
    fun objectUrlsStayInTheCreatingSession() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { owner ->
                val url = owner.execute("URL.createObjectURL(new Blob(['附件']))")
                val address = JsonPrimitive(url)
                runtime.openSession().use { other ->
                    assertEquals("undefined", other.execute("typeof require('node:buffer').resolveObjectURL($address)"))
                    val failure = other.execute(
                        """
                        URL.revokeObjectURL($address)
                        await fetch($address).then(() => 'unexpected', error => error.name)
                        """.trimIndent(),
                    )
                    assertEquals("TypeError", failure)
                    assertEquals("附件", other.execute("await (await fetch('data:,附件')).text()"))
                }
                assertEquals("附件", owner.execute("await (await fetch($address)).text()"))
                owner.execute("URL.revokeObjectURL($address)")
                assertEquals("undefined", owner.execute("typeof require('node:buffer').resolveObjectURL($address)"))
            }
        }
    }

    // 在会话启动后计数，确认首次同步调用才实例化对应模块，重复调用复用实例。
    @Test
    fun lazyCompressionCodecs() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                val result = session.execute(
                    """
                    const z = require('node:zlib')
                    const instantiate = WebAssembly.instantiate
                    let count = 0
                    WebAssembly.instantiate = (...args) => {
                      count++
                      return instantiate(...args)
                    }
                    const values = [z.gunzipSync(z.gzipSync('gzip')).toString(), count]
                    const table = { pack: Reflect.get(z, ['brotli', 'CompressSync'].join('')) }
                    values.push(z.brotliDecompressSync(table.pack('br')).toString(), count)
                    const compress = Reflect.get(z, 'zstdCompressSync')
                    values.push(z.zstdDecompressSync(compress('zstd')).toString(), count)
                    values.push(Buffer.isBuffer(z.brotliCompressSync('again')), count)
                    values
                    """.trimIndent(),
                )
                assertEquals("""["gzip",0,"br",1,"zstd",2,true,2]""", result)
            }
        }
    }

    // 会话信号不会触达其他会话或宿主进程，异常终止不执行普通退出监听器。
    @Test
    fun signalsStayInTheCallingSession() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { survivor ->
                val other = survivor.evaluate("process.pid")
                val trace = CompletableDeferred<String>()
                val options = SessionOptions(onConsole = {
                    trace.complete(it)
                    error("Console receiver failed")
                })
                runtime.openSession(options).use { session ->
                    assertEquals("ESRCH", session.execute("try { process.kill($other, 0) } catch (e) { return e.code }"))
                    val error = runCatching {
                        session.execute("require('node:util').setTraceSigInt(true); process.kill(process.pid, 'SIGINT')")
                    }.exceptionOrNull() as JavaScriptExitException
                    assertEquals("SIGINT", error.signal)
                    assertEquals(130, error.exitCode)
                    assertTrue(withTimeout(1000) { trace.await() }.contains("KEYBOARD_INTERRUPT"))
                    val repeated = runCatching { session.evaluate("1") }.exceptionOrNull() as JavaScriptExitException
                    assertEquals(error.signal, repeated.signal)
                    assertEquals(error.exitCode, repeated.exitCode)
                }
                runtime.openSession().use { session ->
                    val error = runCatching {
                        session.execute("process.on('exit', () => process.exit(7)); process.abort()")
                    }.exceptionOrNull() as JavaScriptExitException
                    assertEquals("SIGABRT", error.signal)
                    assertEquals(134, error.exitCode)
                }
                assertEquals("42", survivor.evaluate("40 + 2"))
            }
        }
    }

    // 保留脚本退出事件可见的有符号整数。操作系统子进程状态只保留低八位。
    @Test
    fun signedExitCodeSurvivesSessionClosure() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            for ((source, expected) in mapOf("-1" to -1, "987" to 987, "4294967295" to -1)) {
                runtime.openSession().use { session ->
                    val outcome = runCatching {
                        session.execute("process.exit($source)")
                    }.exceptionOrNull() as JavaScriptExitException
                    assertEquals(expected, outcome.exitCode)
                    assertEquals(null, outcome.signal)
                    val repeated = runCatching { session.evaluate("1") }.exceptionOrNull() as JavaScriptExitException
                    assertEquals(expected, repeated.exitCode)
                }
            }
        }
    }

    // 对照原生子进程的结束码，退出后不能继续调用宿主或影响同一个引擎里的其他会话。
    @Test
    fun processExitOnlyTerminatesCallingSession() = runBlocking {
        val scripts = context.assets.list("process-exit").orEmpty()
        assertTrue(scripts.isNotEmpty())
        val unexpected = CompletableDeferred<Unit>()
        val options = SessionOptions(
            timeoutMillis = 3_000,
            functions = mapOf("unexpected" to {
                unexpected.complete(Unit)
                JsonPrimitive(false)
            }),
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { survivor ->
                val cases = scripts.sorted().flatMap { name -> listOf(name to false, name to true) }
                for ((name, memory) in cases) {
                    val code = name.substringAfterLast('-').substringBefore('.').toInt()
                    val source = context.assets.open("process-exit/$name").bufferedReader().use { it.readText() }
                    runtime.openSession(options.copy(memoryFileSystem = memory)).use { session ->
                        val error = runCatching { session.execute(source) }.exceptionOrNull()
                        assertTrue("$name $error", error is JavaScriptExitException)
                        assertEquals(name, code, (error as JavaScriptExitException).exitCode)
                        assertTrue(runCatching { session.evaluate("1") }.isFailure)
                    }
                    assertEquals("42", survivor.evaluate("40 + 2"))
                }
            }
        }
        assertTrue(!unexpected.isCompleted)
    }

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

    // 取消排队中的求值不应销毁正在使用的会话，也不应执行被取消的脚本。
    @Test
    fun cancelQueuedEvaluation() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val options = SessionOptions(functions = mapOf("pause" to {
            started.complete(Unit)
            release.await()
            JsonPrimitive(40)
        }))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val first = async { session.execute("globalThis.value = await host.pause()") }
                withTimeout(3000) { started.await() }
                val queued = async(start = CoroutineStart.UNDISPATCHED) {
                    session.execute("globalThis.value = 0")
                }
                queued.cancelAndJoin()
                release.complete(Unit)
                assertEquals("40", first.await())
                assertEquals("42", session.execute("value + 2"))
            }
        }
    }

    // 系统引擎中验证微任务顺序、计时器清除、编码和未授权函数。
    @Test
    fun webGlobalsAndTimerCleanup() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                val result = session.execute(
                    """
                    const trace = []
                    const token = setTimeout(() => trace.push('cancelled'), 0)
                    clearTimeout(token)
                    const micro = queueMicrotask(() => trace.push('micro'))
                    await new Promise(resolve => {
                      const interval = setInterval(value => {
                        trace.push(value)
                        clearInterval(interval)
                        resolve()
                      }, 1, 'tick')
                    })
                    await require('timers/promises').setTimeout(10)
                    trace.push(typeof micro, typeof host.unregistered, btoa(atob('AP8')))
                    trace.push(new TextDecoder().decode(new TextEncoder().encode('中文')))
                    trace
                    """.trimIndent(),
                )
                assertEquals("""["micro","tick","undefined","undefined","AP8=","中文"]""", result)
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
