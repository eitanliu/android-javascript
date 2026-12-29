package android.jsruntime.session

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import androidx.javascriptengine.IsolateTerminatedException
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class TerminationReportTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 正常关闭、脚本可恢复的异常和主动取消不能触发致命错误报告。
    @Test
    fun normalClosureDoesNotReport() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "normal").toFile()
        try {
            val options = SessionOptions(fileAccess = FileAccess(root, writable = true))
            JavaScriptRuntime.connect(context).use { runtime ->
                for (cancel in listOf(false, true)) {
                    runtime.openSession(options).use { session ->
                        assertEquals("false", session.evaluate("process.report.reportOnFatalError"))
                        session.execute("process.report.reportOnFatalError = true")
                        assertTrue(runCatching { session.execute("throw Error('recoverable')") }.isFailure)
                        assertEquals("42", session.evaluate("6*7"))
                        if (cancel) {
                            val outcome = runCatching {
                                withTimeout(150) { session.evaluate("new Promise(() => {})") }
                            }
                            assertTrue(outcome.isFailure)
                        }
                    }
                }
            }
            assertTrue(root.list().orEmpty().isEmpty())
        } finally {
            root.deleteRecursively()
        }
    }

    // 在专用沙箱显式指定小堆，通过系统终止回调核对报告文件、原因和排除字段。
    @Test
    fun memoryTerminationWritesConfiguredReport() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "termination").toFile()
        try {
            val options = SessionOptions(
                fileAccess = FileAccess(root, writable = true),
                // 为引导脚本和报告配置预留空间。后续保留的数组至少占用 64 MiB，仍会触发系统终止。
                heapBytes = 32L * 1024 * 1024,
                timeoutMillis = 20000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val configured = session.execute(
                        """
                        require('fs').mkdirSync('logs')
                        Object.assign(process.report, {
                          directory: 'logs', filename: 'failure.json', reportOnFatalError: true,
                          excludeEnv: true, excludeNetwork: true, compact: true,
                        })
                        process.report.reportOnFatalError
                        """.trimIndent(),
                    )
                    assertEquals("true", configured)
                    val failure = runCatching {
                        session.execute(
                            """
                            globalThis.sample = []
                            for (let i = 0; i < 64; i++) sample.push(new Array(256 * 1024).fill(i))
                            sample.length
                            """.trimIndent(),
                        )
                    }.exceptionOrNull()
                    assertTrue("Expected isolate termination, got $failure", failure is IsolateTerminatedException)
                }
            }
            val report = Json.parseToJsonElement(File(root, "logs/failure.json").readText()).jsonObject
            val header = report.getValue("header").jsonObject
            assertEquals("FatalError", header.getValue("trigger").jsonPrimitive.content)
            assertEquals("failure.json", header.getValue("filename").jsonPrimitive.content)
            assertTrue(header.getValue("event").jsonPrimitive.content.isNotEmpty())
            assertFalse(header.containsKey("networkInterfaces"))
            assertFalse(report.containsKey("environmentVariables"))
        } finally {
            root.deleteRecursively()
        }
    }
}
