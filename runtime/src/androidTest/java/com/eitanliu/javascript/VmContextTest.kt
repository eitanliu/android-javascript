package com.eitanliu.javascript

import androidx.concurrent.futures.await
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VmContextTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private suspend fun SessionContexts.evaluate(id: Int, source: String, timeout: Long = 0): String =
        perform(
            buildJsonArray {
                add("evaluate")
                add(id)
                add(source)
                add(timeout)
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
            SessionContexts { sandbox.createIsolate().also { created.add(it) } }.use { contexts ->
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
            SessionContexts { sandbox.createIsolate() }.use { contexts ->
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
