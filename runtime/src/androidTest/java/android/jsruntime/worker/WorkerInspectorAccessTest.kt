package android.jsruntime.worker

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.jsruntime.WorkerInspectorRequest
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

class WorkerInspectorAccessTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 默认配置下普通 Worker 与内部加载器都不能访问父环境，仍能检查自己的脚本会话。
    @Test
    fun denyMainThreadInspectionByDefault() = runBlocking {
        val source = context.assets.open("system-only/inspector-worker-denied.js").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(timeoutMillis = 20000)).use { session ->
                assertEquals("ok", session.execute(source))
            }
        }
    }

    private val inspectOwner = """
        const { parentPort } = require('node:worker_threads')
        const session = new (require('node:inspector/promises').Session)()
        parentPort.ref()
        async function probe() {
          try {
            session.connectToMainThread()
            const { result } = await session.post('Runtime.evaluate', {
              expression: '[globalThis.owner, typeof host.probe]', returnByValue: true,
            })
            parentPort.postMessage([result.value, typeof host.probe])
          } catch (error) {
            parentPort.postMessage(error.code)
          } finally {
            session.disconnect()
            parentPort.unref()
          }
        }
        probe()
    """.trimIndent()

    private suspend fun JavaScriptSession.runWorker(source: String): String = execute(
        """
        const { Worker } = require('node:worker_threads')
        const { once } = require('node:events')
        const worker = new Worker(${JsonPrimitive(source)}, { eval: true, name: 'same-name' })
        const exit = once(worker, 'exit')
        try {
          const [value] = await once(worker, 'message')
          require('node:assert/strict').deepEqual(await exit, [0])
          return JSON.stringify(value)
        } finally {
          await worker.terminate()
        }
        """.trimIndent(),
    )

    // 相同名称的线程按实际入口区分。两个根在同一个沙箱中保持打开，检查命令只能看到自己的父环境。
    @Test
    fun authorizeEachEntryAndKeepRootsSeparate() = runBlocking {
        val requests = CopyOnWriteArrayList<WorkerInspectorRequest>()
        val options = SessionOptions(
            timeoutMillis = 20000,
            functions = mapOf("probe" to { JsonPrimitive(true) }),
            allowWorkerInspector = {
                requests.add(it)
                it.evaluate && it.entry == inspectOwner
            },
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { first ->
                runtime.openSession(options.copy(functions = emptyMap())).use { second ->
                    first.execute("globalThis.owner = 'first'")
                    second.execute("globalThis.owner = 'second'")
                    assertEquals("""[["first","function"],"undefined"]""", first.runWorker(inspectOwner))
                    assertEquals("""[["second","undefined"],"undefined"]""", second.runWorker(inspectOwner))
                    assertEquals(""""ERR_ACCESS_DENIED"""", first.runWorker("$inspectOwner\n"))
                    assertEquals(3, requests.size)
                    assertTrue(requests.all { it.threadId > 0 && it.name == "same-name" })
                    assertTrue(requests.first().threadId != requests.last().threadId)
                }
            }
        }
    }

    // 即使根允许其直接子线程，孙线程与模块钩子仍无权连接，且不触发根的授权回调。
    @Test
    fun excludeDescendantsAndModuleLoaders() = runBlocking {
        val requests = CopyOnWriteArrayList<WorkerInspectorRequest>()
        val options = SessionOptions(
            timeoutMillis = 20000,
            allowWorkerInspector = {
                requests.add(it)
                true
            },
        )
        val parent = """
            const { Worker, parentPort } = require('node:worker_threads')
            const child = new Worker(${JsonPrimitive(inspectOwner)}, { eval: true, name: 'same-name' })
            child.once('message', value => parentPort.postMessage(value))
        """.trimIndent()
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                assertEquals(""""ERR_ACCESS_DENIED"""", session.runWorker(parent))
                assertEquals(
                    "ok",
                    session.execute(
                        """
                        const { register } = require('node:module')
                        const hook = `
                          import { Session } from 'node:inspector'
                          export function initialize() {
                            const session = new Session()
                            try { session.connectToMainThread() } catch (error) {
                              if (error.code === 'ERR_ACCESS_DENIED') return
                              throw error
                            }
                            throw new Error('Unexpected inspector access')
                          }
                        `
                        register('data:text/javascript,' + encodeURIComponent(hook))
                        'ok'
                        """.trimIndent(),
                    ),
                )
                assertEquals(parent, requests.single().entry)
            }
        }
    }
}
