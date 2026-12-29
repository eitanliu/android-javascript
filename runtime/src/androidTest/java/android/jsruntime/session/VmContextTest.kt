package android.jsruntime.session

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.concurrent.futures.await
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VmContextTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 仅当前会话能恢复自己的解析记录。无法保持隔离或单模块中断时，必须在执行模块正文前拒绝。
    @Test
    fun moduleGraphUsesOnlyItsOwnSession() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(experimentalVmModules = true)
            val token = runtime.openSession(options).use { session ->
                session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const vm = require('node:vm')
                    const context = vm.createContext({})
                    const code = 'globalThis.executed = true; export const value = 42'
                    const unsupported = { code: 'ERR_METHOD_NOT_IMPLEMENTED' }
                    assert.throws(() => new vm.SourceTextModule(code, { context }), unsupported)
                    assert.throws(() => new vm.SyntheticModule([], () => {}, { context }), unsupported)
                    const entry = new vm.SourceTextModule(code)
                    const bytes = entry.createCachedData()
                    await entry.link(() => assert.fail('unexpected import'))
                    await assert.rejects(entry.evaluate({ timeout: 1 }), unsupported)
                    await assert.rejects(entry.evaluate({ breakOnSigint: true }), unsupported)
                    assert.equal(globalThis.executed, undefined)
                    assert.equal(entry.status, 'linked')
                    await entry.evaluate()
                    assert.equal(entry.namespace.value, 42)
                    assert.equal(globalThis.executed, true)
                    return bytes.toString('hex')
                    """.trimIndent(),
                )
            }
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const { SourceTextModule } = require('node:vm')
                    const code = 'globalThis.executed = true; export const value = 42'
                    const cachedData = Buffer.from('$token', 'hex')
                    assert.throws(() => new SourceTextModule(code, { cachedData }), { code: 'ERR_VM_MODULE_CACHED_DATA_REJECTED' })
                    assert.equal(globalThis.executed, undefined)
                    return 'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
    }

    // 缓存按源码和会话匹配，不记录求值结果。改动字节、替换源码或换会话都应回退到重新解析。
    @Test
    fun cachedScriptScope() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            val token = runtime.openSession(SessionOptions()).use { session ->
                session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const { Script } = require('node:vm')
                    const text = '++globalThis.runs'
                    globalThis.runs = 0
                    const first = new Script(text)
                    const bytes = first.createCachedData()
                    assert.equal(first.runInThisContext(), 1)
                    const next = new Script(text, {cachedData: bytes})
                    assert.equal(next.cachedDataRejected, false)
                    assert.equal(next.runInThisContext(), 2)
                    assert.equal(new Script('11 + 31', {cachedData: bytes}).cachedDataRejected, true)
                    bytes[0] ^= 1
                    assert.equal(new Script(text, {cachedData: bytes}).cachedDataRejected, true)
                    first.createCachedData().toString('hex')
                    """.trimIndent(),
                )
            }
            runtime.openSession(SessionOptions()).use { session ->
                val result = session.execute(
                    """
                    const cachedData = Buffer.from('$token', 'hex')
                    globalThis.runs = 20
                    const script = new (require('node:vm').Script)('++globalThis.runs', { cachedData })
                    ;[script.cachedDataRejected, script.runInThisContext()]
                    """.trimIndent(),
                )
                assertEquals("[true,21]", result)
            }
        }
    }

    // 独立 REPL 无法跨 isolate 显示真实 Promise，明确报告不支持并继续处理退出、清空和输入结束。
    @Test
    fun replPromiseDoesNotBlockShutdown() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(timeoutMillis = 15000)).use { session ->
                val result = session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const { once } = require('node:events')
                    const { PassThrough } = require('node:stream')
                    const repl = require('node:repl')
                    const vm = require('node:vm')
                    for (const suffix of ['', '\n.exit\n', '\n.clear\n40 + 2\n.exit\n']) {
                      const input = new PassThrough()
                      const output = new PassThrough()
                      const server = repl.start({ input, output, terminal: false })
                      try {
                        const answer = await vm.runInContext('Promise.resolve(42)', server.context)
                        assert.equal(answer, 42)
                        const done = once(server, 'exit')
                        const source = 'new Promise(() => {})' + suffix
                        if (suffix) input.write(source)
                        else input.end(source)
                        await done
                        assert.equal(server.lastError.code, 'ERR_VM_UNSUPPORTED_VALUE')
                        if (suffix.includes('.clear')) assert.equal(server.last, 42)
                      } finally {
                        server.close()
                        input.destroy()
                        output.destroy()
                      }
                    }
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
    }

    private suspend fun SessionContexts.evaluate(
        id: Int,
        source: String,
        timeout: Long = 0,
        binding: String? = null,
    ): String =
        perform(
            buildJsonArray {
                add("evaluate")
                add(id)
                add(source)
                add(timeout)
                if (binding != null) add(binding)
            },
        ).content

    private suspend fun SessionContexts.send(id: Int, data: String) {
        val reply = perform(
            buildJsonArray {
                add("send")
                add(id)
                add(data)
            },
        )
        assertEquals(JsonNull, reply)
    }

    private suspend fun SessionContexts.receive(id: Int): String = perform(
        buildJsonArray {
            add("receive")
            add(id)
        },
    ).content

    private suspend fun SessionContexts.release(id: Int) {
        perform(
            buildJsonArray {
                add("close")
                add(id)
            },
        )
    }

    // 检查原生全局绑定、Promise 返回值和异常后的复用。未求值的编号不应创建系统实例。
    @Test
    fun independentGlobalBindings() = runBlocking {
        JavaScriptSandbox.createConnectedInstanceAsync(context).await().use { sandbox ->
            val created = mutableListOf<JavaScriptIsolate>()
            SessionContexts(sandbox) { sandbox.createIsolate().also { created.add(it) } }.use { contexts ->
                contexts.release(1)
                assertEquals(0, created.size)
                assertEquals("ok", contexts.evaluate(1, "let n = 40; globalThis.flag = 'child'; 'ok'"))
                assertEquals("42", contexts.evaluate(1, "Promise.resolve(String(n += 2))"))
                assertTrue(runCatching { contexts.evaluate(1, "throw new Error('test')") }.isFailure)
                assertEquals("child:42", contexts.evaluate(1, "flag + ':' + n"))
                assertEquals(1, created.size)
                assertEquals(
                    "undefined,undefined,undefined,undefined,undefined,undefined,undefined",
                    contexts.evaluate(
                        2,
                        """
                        [typeof n, typeof flag, typeof require, typeof process,
                         typeof host, typeof fetch, typeof globalThis.android?.getNamedPort].join(',')
                        """.trimIndent(),
                    ),
                )
                assertEquals(2, created.size)
                contexts.release(1)
                contexts.release(1)
                assertEquals("undefined", contexts.evaluate(1, "typeof n"))
                assertEquals(3, created.size)
            }
            for (isolate in created) {
                assertTrue(runCatching { isolate.evaluateJavaScriptAsync("'unexpected'").await() }.isFailure)
            }
        }
    }

    // 同一编号必须等待前一条 Promise 结算，另一个编号可以独立运行。取消后旧的排队操作不能访问新实例。
    @Test
    fun serializedRequestsAndCancellation() = runBlocking {
        JavaScriptSandbox.createConnectedInstanceAsync(context).await().use { sandbox ->
            SessionContexts(sandbox) { sandbox.createIsolate() }.use { contexts ->
                contexts.evaluate(1, "globalThis.state = 1; 'ready'")
                val pending = async(start = CoroutineStart.UNDISPATCHED) {
                    contexts.evaluate(1, "new Promise(() => {})")
                }
                val queued = async(start = CoroutineStart.UNDISPATCHED) {
                    runCatching { contexts.evaluate(1, "String(++state)") }.exceptionOrNull()
                }
                assertEquals("parallel", contexts.evaluate(2, "'parallel'"))
                assertTrue(queued.isActive)
                pending.cancelAndJoin()
                val failure = withTimeout(5000) { queued.await() }
                assertEquals("ERR_VM_CONTEXT_CLOSED", (failure as SessionContexts.Failure).code)
                assertEquals("undefined", contexts.evaluate(1, "typeof state"))
                val blocked = async(start = CoroutineStart.UNDISPATCHED) {
                    runCatching { contexts.evaluate(1, "new Promise(() => {})") }.isFailure
                }
                contexts.close()
                assertTrue(withTimeout(5000) { blocked.await() })
                assertTrue(runCatching { contexts.evaluate(2, "'unexpected'") }.isFailure)
            }
        }
    }

    // 私有端口只交换字符串。内容即使与宿主请求格式相同也不执行，且不会在兄弟会话间串线。
    @Test
    fun contextPortsCarryOnlyData() = runBlocking {
        JavaScriptSandbox.createConnectedInstanceAsync(context).await().use { sandbox ->
            SessionContexts(sandbox) { sandbox.createIsolate() }.use { contexts ->
                withTimeout(15000) {
                    val source = """
                        __vmPortA.onmessage = event => __vmPortA.postMessage(event.data)
                        ;[Reflect.ownKeys(globalThis).includes('__vmPortA'), typeof host,
                          typeof globalThis.android?.getNamedPort, typeof globalThis.android?.consumeNamedDataAsArrayBuffer].join(',')
                    """.trimIndent()
                    for (id in listOf(1, 2)) {
                        assertEquals("false,undefined,undefined,undefined", contexts.evaluate(id, source, binding = "__vmPortA"))
                    }
                    val messages = listOf("", "消息\n第二行", """{"id":1,"method":"exit","args":[1]}""")
                    for (message in messages) contexts.send(1, message)
                    contexts.send(2, "peer")
                    assertEquals("peer", contexts.receive(2))
                    for (message in messages) assertEquals(message, contexts.receive(1))
                    assertEquals("42", contexts.evaluate(1, "String(6 * 7)"))
                    val invalid = runCatching { contexts.evaluate(3, "''", binding = "__vmPortA; throw 1") }
                    assertTrue(invalid.exceptionOrNull() is IllegalArgumentException)
                    assertEquals("undefined", contexts.evaluate(3, "typeof __vmPortA"))
                    val absent = runCatching { contexts.receive(3) }.exceptionOrNull()
                    assertEquals("ERR_VM_CONTEXT_PORT_UNAVAILABLE", (absent as SessionContexts.Failure).code)
                }
            }
        }
    }

    // 求值未结算时仍可双向收发。单独取消等待者不销毁通道，释放上下文或关闭父会话则结束所有旧等待。
    @Test
    fun contextPortDoesNotWaitForEvaluation() = runBlocking {
        JavaScriptSandbox.createConnectedInstanceAsync(context).await().use { sandbox ->
            SessionContexts(sandbox) { sandbox.createIsolate() }.use { contexts ->
                withTimeout(15000) {
                    val pending = async(start = CoroutineStart.UNDISPATCHED) {
                        contexts.evaluate(
                            1,
                            """
                            new Promise(resolve => {
                              __vmPortB.onmessage = event => resolve(event.data)
                              __vmPortB.postMessage('ready')
                            })
                            """.trimIndent(),
                            binding = "__vmPortB",
                        )
                    }
                    assertEquals("ready", contexts.receive(1))
                    assertTrue(pending.isActive)
                    contexts.send(1, "reply")
                    assertEquals("reply", pending.await())
                    val cancelled = async(start = CoroutineStart.UNDISPATCHED) { contexts.receive(1) }
                    cancelled.cancelAndJoin()
                    contexts.evaluate(1, "__vmPortB.postMessage('still open'); ''")
                    assertEquals("still open", contexts.receive(1))
                    val blocked = List(2) {
                        async(start = CoroutineStart.UNDISPATCHED) {
                            runCatching { contexts.receive(1) }.exceptionOrNull()
                        }
                    }
                    contexts.release(1)
                    contexts.evaluate(1, "__vmPortB.postMessage('new'); ''", binding = "__vmPortB")
                    for (request in blocked) {
                        assertEquals("ERR_VM_CONTEXT_CLOSED", (request.await() as SessionContexts.Failure).code)
                    }
                    assertEquals("new", contexts.receive(1))
                    val last = async(start = CoroutineStart.UNDISPATCHED) {
                        runCatching { contexts.receive(1) }.exceptionOrNull()
                    }
                    contexts.close()
                    assertEquals("ERR_VM_CONTEXT_CLOSED", (last.await() as SessionContexts.Failure).code)
                }
            }
        }
    }

    // 从公开 VM 调用入口验证同一上下文的词法绑定和属性回写，不向子脚本暴露父会话权限。
    @Test
    fun contextDoesNotInheritParentBindings() = runBlocking {
        val options = SessionOptions(
            functions = mapOf("example" to { JsonPrimitive("parent") }),
            modules = mapOf("private.js" to "module.exports = 17"),
            memoryFileSystem = true,
            timeoutMillis = 15000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val value = session.execute(
                    """
                    const vm = require('node:vm')
                    globalThis.parentOnly = 'parent'
                    const scope = vm.createContext({ x: 1 })
                    await vm.runInContext('let n = 2; x += n', scope)
                    const script = new vm.Script('n += x; n')
                    const result = await script.runInContext(scope)
                    const exposure = await vm.runInContext(
                      '[typeof parentOnly, typeof process, typeof require, typeof host, typeof fetch].join(",")',
                      scope,
                    )
                    const other = vm.createContext({})
                    const absent = await vm.runInContext('typeof n', other)
                    return JSON.stringify([result, scope.x, exposure, absent, await host.example(), require('./private.js')])
                    """.trimIndent(),
                )
                assertEquals(
                    """[5,3,"undefined,undefined,undefined,undefined,undefined","undefined","parent",17]""",
                    value,
                )
            }
        }
    }

    // 忙循环只能终止对应的系统 isolate，父会话和其他上下文继续执行。
    @Test
    fun timeoutLeavesParentAndSiblingRunning() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(timeoutMillis = 15000)).use { session ->
                val result = session.execute(
                    """
                    const vm = require('node:vm')
                    const busy = vm.createContext({})
                    const other = vm.createContext({})
                    await vm.runInContext('let answer = 41', other)
                    let code
                    try {
                      await vm.runInContext('while (true) {}', busy, { timeout: 100 })
                    } catch (error) {
                      code = error.code
                    }
                    const answer = await vm.runInContext('++answer', other)
                    return JSON.stringify([code, answer])
                    """.trimIndent(),
                )
                assertEquals("""["ERR_SCRIPT_EXECUTION_TIMEOUT",42]""", result)
                assertEquals("42", session.evaluate("6 * 7"))
            }
        }
    }
}
