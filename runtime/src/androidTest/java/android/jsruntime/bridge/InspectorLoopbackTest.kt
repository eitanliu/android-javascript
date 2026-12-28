package android.jsruntime.bridge

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class InspectorLoopbackTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 两个根会话只管理各自的调试服务。旧释放句柄可关闭本会话重开的端点，不能影响另一会话。
    @Test
    fun keepDebugListenersScoped() = runBlocking {
        val options = SessionOptions(inspectorLoopbackPort = 0, timeoutMillis = 15000)
        val start = """
            const api = require('node:inspector')
            globalThis.previous = api.open.call(api, 0, '127.0.0.1')
            api.url()
        """.trimIndent()
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { first ->
                runtime.openSession(options.copy(memoryFileSystem = true)).use { second ->
                    val left = first.execute(start)
                    val right = second.execute(start)
                    assertNotEquals(left, right)
                    assertEquals(
                        "undefined",
                        first.execute(
                            """
                            const api = require('node:inspector/promises')
                            api.close()
                            api.open(0, '127.0.0.1')
                            previous[Symbol.dispose]()
                            typeof api.url()
                            """.trimIndent(),
                        ),
                    )
                    assertEquals(right, second.execute("require('node:inspector').url()"))
                    assertEquals(
                        "undefined",
                        second.execute("const api = require('node:inspector'); api.close(); typeof api.url()"),
                    )
                }
            }
        }
    }

    // 没有单独授权时不能打开回环调试器。
    @Test
    fun inspectorIsDisabledByDefault() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                assertEquals(
                    "ERR_ACCESS_DENIED",
                    session.execute(
                        """
                        const inspector = require('node:inspector')
                        try {
                          inspector.open(0, '127.0.0.1')
                          throw Error('Inspector opened without permission')
                        } catch (error) {
                          return error.code
                        }
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    // 等待式打开必须收到客户端恢复命令。专用端口不能用于普通监听，关闭后不保留调试地址。
    @Test
    fun inspectorWaitsForLocalClient() = runBlocking {
        withTimeout(15000) {
            InspectorLoopbackClient().use { client ->
                val options = SessionOptions(
                    inspectorLoopbackPort = 0,
                    functions = mapOf("resumeInspector" to client::resume),
                )
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(options).use { session ->
                        val result = session.execute(
                            """
                            const inspector = require('node:inspector/promises')
                            const { once } = require('node:events')
                            const server = require('node:net').createServer()
                            const denied = once(server, 'error')
                            server.listen(0, '127.0.0.1')
                            const [error] = await denied
                            let started = false
                            const completed = new Promise(resolve => {
                              function attach() {
                                const endpoint = inspector.url()
                                if (!endpoint) return setImmediate(attach)
                                started = true
                                resolve(host.resumeInspector(endpoint))
                              }
                              setImmediate(attach)
                            })
                            const target = inspector.open(0, '127.0.0.1', true)
                            const waited = started
                            const value = await completed
                            target[Symbol.dispose]()
                            inspector.close()
                            return [error.code, waited, value, inspector.url() === undefined]
                            """.trimIndent(),
                        )
                        assertEquals("""["EACCES",true,42,true]""", result)
                    }
                }
            }
        }
    }
}
