package android.jsruntime.session

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ProcessAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TestFileIsolationTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun request(script: String) = buildJsonArray {
        add(buildJsonObject { put("fixtures/data.json", """{"value":42}""") })
        add(script)
    }

    // 仅接收本次发送的模块与指定引擎配置。关闭、异常或退出后，再次执行没有之前的全局或内存文件。
    @Test
    fun privateVolumesAndExitStatus() = runBlocking {
        val parent = SessionOptions(
            modules = mapOf("parent.js" to "module.exports = 1"),
            functions = mapOf("secret" to { JsonNull }),
            timeoutMillis = 15000,
            useNodeReleaseMetadata = true,
            noProcessWarnings = true,
            childProcessAccess = ChildProcessAccess { error("Unexpected process request") },
            allowWorkerInspector = { true },
            workerFileAccess = { error("Unexpected Worker directory request") },
            experimentalWebStorage = true,
            localStorageFile = context.cacheDir.resolve("parent-only.db"),
            processAccess = ProcessAccess(resources = true),
            inspectorLoopbackPort = 0,
            pseudoTerminal = true,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            SessionTestFiles(parent) { options ->
                assertTrue(options.memoryFileSystem)
                assertTrue(options.functions.isEmpty())
                assertEquals(setOf("fixtures/data.json"), options.modules.keys)
                assertEquals(parent.timeoutMillis, options.timeoutMillis)
                assertEquals(parent.heapBytes, options.heapBytes)
                assertTrue(options.noProcessWarnings && options.useNodeReleaseMetadata)
                assertNull(options.fileAccess)
                assertNull(options.socketAccess)
                assertNull(options.networkAccess)
                assertNull(options.webSocketAccess)
                assertNull(options.childProcessAccess)
                assertNull(options.allowWorkerInspector)
                assertNull(options.workerFileAccess)
                assertTrue(options.experimentalWebStorage)
                assertNull(options.localStorageFile)
                assertNull(options.inspectorLoopbackPort)
                assertTrue(!options.pseudoTerminal && !options.processAccess.resources)
                runtime.openSession(options)
            }.use { files ->
                val first = files.perform(
                    request(
                        """
                        globalThis.fileMarker = 1
                        require('node:fs').writeFileSync('child.txt', 'temporary')
                        return String(require('./fixtures/data.json').value)
                        """.trimIndent(),
                    ),
                )
                val expected = buildJsonObject {
                    put("value", "42")
                    put("code", 0)
                }
                assertEquals(expected, first)
                assertTrue(runCatching { files.perform(request("throw Error('test file failed')")) }.isFailure)
                assertEquals(buildJsonObject { put("code", 7) }, files.perform(request("process.exit(7)")))
                val last = files.perform(
                    request(
                        """
                        const fs = require('node:fs')
                        return [typeof fileMarker, typeof host.secret, fs.existsSync('child.txt'), fs.existsSync('parent.js')]
                        """.trimIndent(),
                    ),
                )
                assertEquals(JsonPrimitive("""["undefined","undefined",false,false]"""), last["value"])
            }
        }
    }

    // 分别取消单次请求和整个父级。验证忙循环与挂起 Promise 均被关闭，其他会话还能继续执行。
    @Test
    fun cancelRequestAndCloseParent() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { sibling ->
                for (closeParent in listOf(false, true)) {
                    val started = CompletableDeferred<JavaScriptSession>()
                    SessionTestFiles(SessionOptions(timeoutMillis = 15000)) { options ->
                        val child = runtime.openSession(options)
                        object : JavaScriptSession by child {
                            override suspend fun execute(body: String): String {
                                started.complete(child)
                                return child.execute(body)
                            }
                        }
                    }.use { files ->
                        val task = async(Dispatchers.IO) {
                            val code = if (closeParent) "await new Promise(() => {})" else "while (true) {}"
                            files.perform(request(code))
                        }
                        val child = withTimeout(10000) { started.await() }
                        if (closeParent) files.close() else task.cancel()
                        withTimeout(5000) { task.join() }
                        assertTrue(task.isCancelled)
                        assertTrue(runCatching { child.evaluate("1") }.isFailure)
                        assertEquals("42", sibling.evaluate("6 * 7"))
                        if (closeParent) assertTrue(runCatching { files.perform(request("1")) }.isFailure)
                    }
                }
            }
        }
    }

    // 通过 node:test.run 默认入口验证文件间互不影响，异常和非零退出不阻止后续文件。
    @Test
    fun defaultRunContinuesAfterExit() = runBlocking {
        val options = SessionOptions(memoryFileSystem = true, timeoutMillis = 30000)
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const fs = require('node:fs')
                    const { run } = require('node:test')
                    const files = ['first.test.cjs', 'throw.test.cjs', 'exit.test.cjs', 'last.test.cjs']
                    fs.writeFileSync(files[0], `
                      require('node:test').test('first', () => {
                        globalThis.fileMarker = 1
                        process.env.AJR_ISOLATED_FILE = 'first'
                      })
                    `)
                    fs.writeFileSync(files[1], "throw Error('broken fixture')")
                    fs.writeFileSync(files[2], 'process.exit(7)')
                    fs.writeFileSync(files[3], `
                      require('node:test').test('last', () => {
                        const assert = require('node:assert/strict')
                        assert.equal(typeof fileMarker, 'undefined')
                        assert.equal(process.env.AJR_ISOLATED_FILE, undefined)
                      })
                    `)
                    const passed = []
                    const failed = []
                    let summary
                    for await (const { type, data } of run({ files, concurrency: 1 })) {
                      if (type === 'test:pass') passed.push(data.name)
                      if (type === 'test:fail') failed.push(data.details.error.exitCode)
                      if (type === 'test:summary' && !data.file) summary = data
                    }
                    return [passed, failed, summary.success, summary.counts.tests, typeof fileMarker, 'AJR_ISOLATED_FILE' in process.env]
                    """.trimIndent(),
                )
                assertEquals("""[["first","last"],[1,7],false,4,"undefined",false]""", result)
                assertEquals("42", session.evaluate("6 * 7"))
            }
        }
    }
}
