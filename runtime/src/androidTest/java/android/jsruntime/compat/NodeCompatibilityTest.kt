package android.jsruntime.compat

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptRuntime
import android.os.Build
import android.os.SystemClock
import androidx.javascriptengine.IsolateTerminatedException
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.UUID

class NodeCompatibilityTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 普通仪器测试检查系统引擎可用。控制端传入批次时每例新建会话，逐条落盘以便定位异常退出。
    @Test
    fun executeSuite() = runBlocking(Dispatchers.IO) {
        val ticket = InstrumentationRegistry.getArguments().getString("nodeCompatibility")?.let(UUID::fromString)
        JavaScriptRuntime.connect(context).use { runtime ->
            if (ticket == null) {
                runtime.openSession().use { session ->
                    assertEquals("a/c", session.execute("require('node:path').posix.join('a','b','../c')"))
                }
                return@use
            }
            val input = File(context.cacheDir, "node-compat-$ticket")
            val output = File(context.cacheDir, "node-compat-$ticket.out")
            val metadata = buildJsonObject {
                put("platform", "android")
                put("arch", Build.SUPPORTED_ABIS.first())
                put("sdk", Build.VERSION.SDK_INT)
                put("runtimeVersion", JavaScriptRuntime.inspect(context).version)
            }
            output.bufferedWriter().use { writer ->
                fun emit(record: JsonObject) {
                    writer.write(record.toString())
                    writer.newLine()
                    writer.flush()
                }
                emit(metadata)
                input.bufferedReader().use { reader ->
                    while (true) {
                        val line = reader.readLine() ?: break
                        val test = Json.parseToJsonElement(line).jsonObject
                        val id = test.getValue("id").jsonPrimitive.content
                        emit(buildJsonObject {
                            put("id", id)
                            put("started", true)
                        })
                        val started = SystemClock.elapsedRealtime()
                        val result = runCase(runtime, test)
                        emit(buildJsonObject {
                            put("id", id)
                            put("durationMs", SystemClock.elapsedRealtime() - started)
                            for ((key, value) in result) put(key, value)
                        })
                        // 引擎异常可能使整个连接失效。先交付当前失败，剩余用例由控制端使用独立连接执行。
                        when (result["status"]?.jsonPrimitive?.content) {
                            "timeout", "crash", "error" -> break
                        }
                    }
                }
            }
        }
    }

    private suspend fun runCase(runtime: JavaScriptRuntime, test: JsonObject): JsonObject {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "node-case").toFile()
        try {
            return CompatibilityCase(context, runtime, test, directory).execute()
        } catch (exit: JavaScriptExitException) {
            return buildJsonObject {
                put("status", if (test["expectedExit"]?.jsonPrimitive?.int == exit.exitCode) "pass" else "fail")
                put("exitCode", exit.exitCode)
                put("stdout", "")
                put("stderr", "")
            }
        } catch (failure: Exception) {
            val status = when (failure) {
                is TimeoutCancellationException -> "timeout"
                is CancellationException -> throw failure
                is IsolateTerminatedException -> "crash"
                else -> "error"
            }
            return buildJsonObject {
                put("status", status)
                put("stdout", "")
                put("stderr", "")
                put("exitCode", JsonNull)
                put("error", buildJsonObject {
                    put("name", failure.javaClass.simpleName)
                    put("message", failure.message.orEmpty())
                })
            }
        } finally {
            directory.deleteRecursively()
        }
    }
}
