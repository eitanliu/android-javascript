package android.jsruntime.compat

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class V8CoverageTest {
    // 覆盖快照只能写入显式开启的内存卷或可写目录，配置本身不会创建文件。
    @Test
    fun rejectMissingOrReadOnlyVolume() {
        assertThrows(IllegalArgumentException::class.java) {
            SessionOptions(coverageDirectory = "coverage")
        }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "v8-readonly-").toFile()
        try {
            assertThrows(IllegalArgumentException::class.java) {
                SessionOptions(fileAccess = FileAccess(root), coverageDirectory = "coverage")
            }
            assertTrue(root.listFiles().orEmpty().isEmpty())
        } finally {
            root.deleteRecursively()
        }
    }

    private val modules = mapOf(
        "lib/count one.cjs" to """
            'use strict'
            const __nodeCoverage = 'source-text-should-not-leak'
            function choose(flag) {
              if (flag) return __nodeCoverage.length
              return 0
            }
            module.exports = choose
        """.trimIndent(),
        "lib/calc.mjs" to "export const twice = n => n * 2",
        "unused.cjs" to "throw Error('must not load')",
    )

    private fun withDirectory(block: suspend (JavaScriptRuntime, File, SessionOptions) -> Unit) = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "v8-coverage-").toFile()
        try {
            val options = SessionOptions(
                modules = modules,
                fileAccess = FileAccess(root, writable = true),
                coverageDirectory = "coverage",
                timeoutMillis = 15_000L,
            )
            JavaScriptRuntime.connect(context).use { runtime -> block(runtime, root, options) }
        } finally {
            root.deleteRecursively()
        }
    }

    private fun reports(root: File): List<List<JsonObject>> {
        val files = root.resolve("coverage").listFiles().orEmpty().sortedBy { it.name }
        return files.map { file ->
            assertTrue(file.name.matches(Regex("""coverage-\d+-\d+-\d+\.json""")))
            val text = file.readText()
            assertFalse(text.contains(root.canonicalPath))
            assertFalse(text.contains("source-text-should-not-leak"))
            val report = Json.parseToJsonElement(text).jsonObject
            assertTrue(report.getValue("timestamp").jsonPrimitive.content.toDouble().isFinite())
            report.getValue("result").jsonArray.map { it.jsonObject }
        }
    }

    private fun calls(script: JsonObject, name: String): Int {
        val function = script.getValue("functions").jsonArray.single {
            it.jsonObject.getValue("functionName").jsonPrimitive.content == name
        }.jsonObject
        return function.getValue("ranges").jsonArray.first().jsonObject.getValue("count").jsonPrimitive.int
    }

    // 真实宿主写入必须在执行返回时完成。只输出已运行的项目 URL，第二份快照只包含增量。
    @Test
    fun snapshotsResetAndStop() = withDirectory { runtime, root, options ->
        runtime.openSession(options).use { session ->
            assertEquals(
                "42",
                session.execute(
                    """
                    const choose = require('./lib/count one.cjs')
                    const { twice } = await import('./lib/calc.mjs')
                    choose(true)
                    require('node:v8').takeCoverage()
                    twice(21)
                    """.trimIndent(),
                ),
            )
            val first = reports(root).single()
            val urls = first.associateBy { it.getValue("url").jsonPrimitive.content }
            assertEquals(setOf("file:///lib/count%20one.cjs", "file:///lib/calc.mjs"), urls.keys)
            val common = urls.getValue("file:///lib/count%20one.cjs")
            assertEquals(1, calls(common, "choose"))
            assertEquals(0, calls(urls.getValue("file:///lib/calc.mjs"), "twice"))
            session.execute(
                """
                const v8 = require('v8')
                const choose = require('./lib/count one.cjs')
                choose(false)
                choose(false)
                v8.takeCoverage()
                v8.stopCoverage()
                choose(true)
                v8.takeCoverage()
                """.trimIndent(),
            )
            val snapshots = reports(root)
            assertEquals(2, snapshots.size)
            val delta = snapshots.last()
            assertEquals(2, calls(delta.single { it["url"] == common["url"] }, "choose"))
            assertEquals(1, calls(delta.single { it["url"] != common["url"] }, "twice"))
            assertEquals(common["scriptId"], delta.single { it["url"] == common["url"] }["scriptId"])
            val exit = runCatching { session.execute("process.exit(0)") }.exceptionOrNull()
            assertEquals(0, (exit as JavaScriptExitException).exitCode)
            assertEquals(2, reports(root).size)
        }
    }

    // 退出回调的调用也计入最后一份快照，写入完成后仍保留脚本设置的退出码。
    @Test
    fun explicitExitFlushesFinalReport() = withDirectory { runtime, root, options ->
        runtime.openSession(options).use { session ->
            val exit = runCatching {
                session.execute(
                    """
                    const choose = require('./lib/count one.cjs')
                    choose(true)
                    process.on('exit', () => choose(false))
                    process.exit(7)
                    """.trimIndent(),
                )
            }.exceptionOrNull()
            assertEquals(7, (exit as JavaScriptExitException).exitCode)
            assertEquals(2, calls(reports(root).single().single(), "choose"))
        }
    }

    // 目录名冲突不能覆盖已有文件或静默成功，解除冲突后同一会话可再次采集。
    @Test
    fun writeFailureIsReportedAndRecoverable() = withDirectory { runtime, root, options ->
        val conflict = root.resolve("coverage")
        conflict.writeText("existing")
        runtime.openSession(options).use { session ->
            val source = "require('./lib/count one.cjs')(false); require('v8').takeCoverage(); 42"
            val failure = runCatching { session.execute(source) }.exceptionOrNull()
            assertTrue(failure != null && failure !is JavaScriptExitException)
            assertEquals("existing", conflict.readText())
            assertTrue(conflict.delete())
            assertEquals("42", session.execute(source))
            assertEquals(1, calls(reports(root).single().single(), "choose"))
        }
    }

    // 仅脚本自行设置同名环境变量不能启用采集，也不应改变函数源码。
    @Test
    fun disabledSessionKeepsSourceUnchanged() = withDirectory { runtime, root, options ->
        runtime.openSession(options.copy(coverageDirectory = null)).use { session ->
            val declaration = session.execute(
                """
                process.env.NODE_V8_COVERAGE = 'coverage'
                const choose = require('./lib/count one.cjs')
                choose(true)
                require('node:v8').takeCoverage()
                choose.toString()
                """.trimIndent(),
            )
            assertTrue(modules.getValue("lib/count one.cjs").contains(declaration))
            assertFalse(root.resolve("coverage").exists())
        }
    }
}
