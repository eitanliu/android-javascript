package android.jsruntime.worker

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.jsruntime.WorkerFileRequest
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList

class WorkerFileAccessTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private val reader = """
        import { once } from 'node:events'
        import { readFile, writeFile } from 'node:fs/promises'
        import { Worker, parentPort, threadId, workerData } from 'node:worker_threads'
        const read = await readFile('sample.txt', 'utf8').catch(error => error.code)
        const write = await writeFile('new.txt', 'not permitted').then(() => 'written', error => error.code)
        const checks = [read, write]
        if (workerData === true) {
          const nested = new Worker(new URL('./read.mjs', import.meta.url), { name: 'reader', argv: ['probe', 7] })
          const exit = once(nested, 'exit')
          const [response] = await once(nested, 'message')
          checks.push(response.checks, ...await exit)
        }
        parentPort.postMessage({ threadId, checks })
    """.trimIndent()

    private val project = SessionOptions(
        modules = mapOf(
            "workers/read.mjs" to reader,
            "workers/other.mjs" to reader,
        ),
        timeoutMillis = 20000,
    )

    private suspend fun withDirectory(check: suspend (File) -> Unit) {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "worker-files").toFile()
        try {
            val sample = directory.resolve("sample.txt").apply { writeText("local fixture") }
            check(directory)
            assertEquals("local fixture", sample.readText())
            assertFalse(directory.resolve("new.txt").exists())
        } finally {
            directory.deleteRecursively()
        }
    }

    private suspend fun JavaScriptSession.readWith(entry: String, nested: Boolean = false): String = execute(
        """
        const { Worker } = require('node:worker_threads')
        const { once } = require('node:events')
        const worker = new Worker(${JsonPrimitive(entry)}, { name: 'reader', argv: ['probe', 7], workerData: $nested })
        const id = worker.threadId
        const exit = once(worker, 'exit')
        const [response] = await once(worker, 'message')
        require('node:assert/strict').equal(response.threadId, id)
        require('node:assert/strict').deepEqual(await exit, [0])
        return JSON.stringify(response.checks)
        """.trimIndent(),
    )

    // 根目录默认只属于父会话，Worker 仍可加载同一份项目源码。
    @Test
    fun deniesParentDirectoryByDefault() = runBlocking {
        withDirectory { directory ->
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(project.copy(fileAccess = FileAccess(directory))).use { session ->
                    assertEquals("local fixture", session.execute("return await require('fs/promises').readFile('sample.txt', 'utf8')"))
                    assertEquals("""["EACCES","EACCES"]""", session.readWith("./workers/read.mjs"))
                }
            }
        }
    }

    // 只授权指定入口。另一个同名同参数入口和使用原入口的孙线程均不能继承目录。
    @Test
    fun grantsReadOnlyAccessOnlyToSelectedEntry() = runBlocking {
        withDirectory { directory ->
            val requests = CopyOnWriteArrayList<WorkerFileRequest>()
            val options = project.copy(
                workerFileAccess = {
                    requests.add(it)
                    if (!it.evaluate && it.entry == "/workers/read.mjs") FileAccess(directory) else null
                },
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    assertEquals(
                        """["local fixture","EACCES",["EACCES","EACCES"],0]""",
                        session.readWith("./workers/read.mjs", nested = true),
                    )
                    assertEquals("""["EACCES","EACCES"]""", session.readWith("./workers/other.mjs"))
                    assertEquals(
                        "EACCES",
                        session.execute("return await require('fs/promises').readFile('sample.txt').catch(error => error.code)"),
                    )
                }
            }
            assertEquals(listOf("/workers/read.mjs", "/workers/other.mjs"), requests.map { it.entry })
            assertTrue(requests.all { !it.evaluate && it.threadId > 0 && it.name == "reader" })
            assertTrue(requests.all { it.arguments == listOf("probe", "7") })
            assertTrue(requests.first().threadId != requests.last().threadId)
        }
    }

    // 加载器使用专用线程。即使宿主允许所有普通入口，加载器也不能请求或读取目录。
    @Test
    fun excludesModuleLoaders() = runBlocking {
        withDirectory { directory ->
            val requests = CopyOnWriteArrayList<WorkerFileRequest>()
            val options = project.copy(
                workerFileAccess = {
                    requests.add(it)
                    FileAccess(directory)
                },
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { register } = require('node:module')
                        const hook = `
                          import { readFile } from 'node:fs/promises'
                          export async function initialize() {
                            const result = await readFile('sample.txt', 'utf8').catch(error => error.code)
                            if (result !== 'EACCES') throw new Error('Unexpected loader file access')
                          }
                        `
                        register('data:text/javascript,' + encodeURIComponent(hook))
                        return 'initialized'
                        """.trimIndent(),
                    )
                    assertEquals("initialized", result)
                }
            }
            assertTrue(requests.isEmpty())
        }
    }

    // 授权策略抛错时不执行入口，不发送 online 或用户消息。错误和退出事件之后，原父会话仍可求值。
    @Test
    fun propagatesPolicyFailureAndKeepsParentUsable() = runBlocking {
        val requests = CopyOnWriteArrayList<WorkerFileRequest>()
        val script = "require('node:worker_threads').parentPort.postMessage('unexpected')"
        val options = project.copy(
            workerFileAccess = {
                requests.add(it)
                error("worker directory unavailable")
            },
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const { Worker } = require('node:worker_threads')
                    const worker = new Worker(${JsonPrimitive(script)}, { eval: true, name: 'reader', argv: ['probe'] })
                    const events = []
                    worker.on('online', () => events.push('online'))
                    worker.on('message', message => events.push(message))
                    worker.on('error', error => events.push(error.message))
                    events.push(await new Promise(resolve => worker.once('exit', resolve)))
                    return JSON.stringify(events)
                    """.trimIndent(),
                )
                assertEquals("""["worker directory unavailable",1]""", result)
                assertEquals("42", session.execute("40 + 2"))
            }
        }
        val request = requests.single()
        assertTrue(request.evaluate)
        assertEquals(script, request.entry)
        assertEquals(listOf("probe"), request.arguments)
    }

    // 宿主抛出的退出或取消异常不能伪装成脚本退出，未打开的 Worker 必须报告启动错误。
    @Test
    fun distinguishesPolicyExceptionsFromWorkerExit() = runBlocking {
        val errors = listOf(JavaScriptExitException(0), CancellationException("host policy stopped"))
        JavaScriptRuntime.connect(context).use { runtime ->
            for (failure in errors) {
                runtime.openSession(project.copy(workerFileAccess = { throw failure })).use { session ->
                    val result = session.execute(
                        """
                        const { Worker } = require('node:worker_threads')
                        const worker = new Worker('process.exit(0)', { eval: true })
                        const events = []
                        worker.on('online', () => events.push('online'))
                        worker.on('error', error => events.push(error.message))
                        events.push(await new Promise(resolve => worker.once('exit', resolve)))
                        return events
                        """.trimIndent(),
                    )
                    assertEquals("[${JsonPrimitive(failure.message)},1]", result)
                }
            }
        }
    }

    // terminate 在授权尚未返回时终止该请求，既不执行入口，也不向父端发送策略错误。
    @Test
    fun terminateInterruptsPendingDirectoryRequest() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val stopped = CompletableDeferred<Unit>()
        val pending = CountDownLatch(1)
        val options = project.copy(workerFileAccess = {
            started.complete(Unit)
            try {
                pending.await()
                null
            } finally {
                stopped.complete(Unit)
            }
        })
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    withTimeout(10000) {
                        val launch = async {
                            session.execute(
                                """
                                const { Worker } = require('node:worker_threads')
                                const worker = globalThis.pendingWorker = new Worker('process.exit(0)', { eval: true })
                                const events = globalThis.workerEvents = []
                                worker.on('online', () => events.push('online'))
                                worker.on('error', () => events.push('error'))
                                'ready'
                                """.trimIndent(),
                            )
                        }
                        started.await()
                        assertEquals("ready", launch.await())
                        assertEquals("[1,[]]", session.execute("return [await pendingWorker.terminate(), workerEvents]"))
                        stopped.await()
                    }
                    assertEquals("42", session.execute("6 * 7"))
                }
            }
        } finally {
            pending.countDown()
        }
    }
}
