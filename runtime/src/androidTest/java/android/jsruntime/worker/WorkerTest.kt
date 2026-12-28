package android.jsruntime.worker

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class WorkerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 并发 Worker 读取本次打开时的源码快照，分别维护模块缓存。新会话读取后续修改。
    @Test
    fun shareProjectSnapshot() = runBlocking {
        val modules = mutableMapOf(
            "state.cjs" to "let n = 0; module.exports = () => ['中文🚲', ++n]",
            "worker.cjs" to "require('worker_threads').parentPort.postMessage(require('./state.cjs')())",
            "unused.js" to "// " + "测试\"".repeat(300000),
        )
        val options = SessionOptions(modules = modules, timeoutMillis = 30000)
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                modules["state.cjs"] = "module.exports = () => ['new', 0]"
                val result = session.execute(
                    """
                    const { Worker } = require('worker_threads')
                    const { once } = require('events')
                    const state = require('./state.cjs')
                    state()
                    const values = await Promise.all(Array.from({ length: 3 }, async () => {
                      const worker = new Worker('./worker.cjs')
                      const exit = once(worker, 'exit')
                      const [data] = await once(worker, 'message')
                      await exit
                      return data
                    }))
                    ;[state(), ...values]
                    """.trimIndent(),
                )
                assertEquals("""[["中文🚲",2],["中文🚲",1],["中文🚲",1],["中文🚲",1]]""", result)
            }
            runtime.openSession(options).use { session ->
                assertEquals("""["new",0]""", session.evaluate("require('./state.cjs')()"))
            }
        }
    }

    // 模块可以作为消息内容，但不能通过转移列表分离。
    @Test
    fun rejectModuleTransferList() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                val errors = session.execute(
                    """
                    const { Worker } = require('worker_threads')
                    const wasm = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
                    try {
                      new Worker('', { eval: true, workerData: wasm, transferList: [wasm] })
                      return false
                    } catch (error) {
                      return error.name === 'DataCloneError' && error.code === 25
                    }
                    """.trimIndent(),
                )
                assertEquals("true", errors)
            }
        }
    }

    // 子会话可以按项目相对路径导入 ES 模块。与主线程共用逻辑 PID，不能调用主线程的宿主函数或浏览授权目录。
    @Test
    fun startModuleWorker() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "worker").toFile()
        try {
            directory.resolve("private.txt").writeText("fixture")
            val options = SessionOptions(
                modules = mapOf(
                    "workers/math.mjs" to "export const multiply = (a, b) => a * b",
                    "workers/start.mjs" to """
                        import { parentPort, workerData, threadId } from 'node:worker_threads'
                        import { readFile } from 'node:fs/promises'
                        import { multiply } from './math.mjs'
                        const file = await readFile('private.txt', 'utf8').catch(error => error.code)
                        parentPort.postMessage([
                          threadId, process.pid, typeof host.echo, file, multiply(...workerData),
                          import.meta.url, process.argv[1],
                        ])
                    """.trimIndent(),
                ),
                functions = mapOf("echo" to { JsonNull }),
                fileAccess = FileAccess(directory),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        import { Worker } from 'node:worker_threads'
                        import { once } from 'node:events'
                        const local = await require('fs/promises').readFile('/private.txt', 'utf8')
                        const file = new URL('./workers/start.mjs', import.meta.url)
                        const thread = new Worker(file, { workerData: [6, 7] })
                        const id = thread.threadId
                        const exit = once(thread, 'exit')
                        const [[child, pid, ...data]] = await once(thread, 'message')
                        ;[local, id === child, pid === process.pid, ...data, ...await exit]
                        """.trimIndent(),
                    )
                    assertEquals(
                        """["fixture",true,true,"undefined","EACCES",42,"file:///workers/start.mjs","/workers/start.mjs",0]""",
                        result,
                    )
                }
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 终止正在计算的 Worker 后，父会话和随后新建的 Worker 仍可使用。
    @Test
    fun terminateBusyWorker() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(timeoutMillis = 15000)).use { session ->
                val result = session.execute(
                    """
                    const { Worker } = require('node:worker_threads')
                    const { once } = require('node:events')
                    const busy = new Worker(`
                      const { parentPort } = require('node:worker_threads')
                      parentPort.postMessage('computing')
                      const until = Date.now() + 30000
                      while (Date.now() < until) {}
                    `, { eval: true })
                    const [status] = await once(busy, 'message')
                    const code = await busy.terminate()
                    const next = new Worker("require('worker_threads').parentPort.postMessage(42)", { eval: true })
                    ;[status, code, ...await once(next, 'message')]
                    """.trimIndent(),
                )
                assertEquals("""["computing",1,42]""", result)
            }
        }
    }

    // 关闭有活动子任务的父会话，不应阻塞整个系统沙箱，其他会话和新连接均可继续执行。
    @Test
    fun closeWorkerWithParent() = runBlocking {
        val started = CompletableDeferred<Unit>()
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(functions = mapOf("ready" to {
                started.complete(Unit)
                JsonNull
            }))
            runtime.openSession(options).use { session ->
                session.execute(
                    """
                    const { Worker } = require('worker_threads')
                    const child = new Worker("require('worker_threads').parentPort.on('message', () => {})", { eval: true })
                    child.on('online', () => host.ready())
                    true
                    """.trimIndent(),
                )
                withTimeout(10000) { started.await() }
            }
            runtime.openSession().use { session -> assertEquals("42", session.execute("6 * 7")) }
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session -> assertTrue(session.execute("true").toBoolean()) }
        }
    }
}
