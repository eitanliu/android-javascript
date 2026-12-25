package com.eitanliu.javascript

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import java.util.UUID

class PiDocumentTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 仅显式指定实时请求时读取本次调试管道，不把配置拼入求值脚本、测试参数或设备文件。
    private suspend fun connection(batch: File): JsonObject = withContext(Dispatchers.IO) {
        val fd = Os.open(batch.path + ".pipe", OsConstants.O_RDONLY or OsConstants.O_NONBLOCK or OsConstants.O_NOFOLLOW, 0)
        try {
            check(OsConstants.S_ISFIFO(Os.fstat(fd).st_mode))
            val output = ByteArrayOutputStream()
            val bytes = ByteArray(4096)
            withTimeout(30000) {
                while (true) {
                    val length = try {
                        Os.read(fd, bytes, 0, bytes.size)
                    } catch (error: ErrnoException) {
                        if (error.errno != OsConstants.EAGAIN) throw error
                        0
                    }
                    if (length == 0) {
                        delay(30)
                        continue
                    }
                    output.write(bytes, 0, length)
                    if (bytes[length - 1] == '\n'.code.toByte()) break
                }
            }
            Json.parseToJsonElement(output.toString("UTF-8")).jsonObject
        } finally {
            Os.close(fd)
        }
    }

    // 只为离线测试放行原始用例中的固定命令。所有参数分开传递，不把 argv 拼入 shell 程序。
    private fun commands(root: File) = ChildProcessAccess { request ->
        val scripts = setOf(
            "cat notes.txt",
            "cat /tmp/1gb.txt",
            "ls",
            "pwd",
            "echo venv: \$VIRTUAL_ENV",
            "source .venv/bin/activate\necho venv: \$VIRTUAL_ENV",
            "printf out; printf err >&2; printf more",
            "printf x > made.txt; exit 3",
            "i=0; while [ \$i -lt 2000 ]; do echo line-\$i; i=\$((i+1)); done",
            "sleep 2",
            "ln -s target.txt link.txt && ln -s sub dirlink",
            "ln -s ../data/real.md config/AGENTS.md",
        )
        val args = request.arguments
        val shell = args.size == 2 && args[0] == "-c" && args[1] in scripts ||
            args == listOf(
                "-c", "printf \"%s|%s\" \"\$1\" \"\$2\"", "argv0",
                "it's \$(touch pwned) `touch pwned` *; touch pwned", "a b",
            )
        val directory = root.resolve(request.cwd.removePrefix("/")).canonicalFile
        if (request.environment.isNotEmpty() || !directory.startsWith(root.canonicalFile)) return@ChildProcessAccess null
        val program = when {
            request.file == "sh" && shell && request.stdio == listOf("ignore", "pipe", "pipe") -> "/system/bin/sh"
            request.file == "which" && args == listOf("bash") && request.stdio == listOf("ignore", "pipe", "ignore") -> "/system/bin/which"
            else -> return@ChildProcessAccess null
        }
        ProcessBuilder(listOf(program) + args).directory(directory).apply {
            environment().clear()
            environment()["PATH"] = "/system/bin"
        }
    }

    // 逐个打开真实后端，每组用官方的 32 项断言检查提交回执、分页、任务和文档。
    @Test
    fun verifyStorageContracts() = runBlocking {
        verifyContracts(listOf("memory", "jsonl", "sqlite", "store"), 32)
    }

    // 比对默认监听和主动轮询下的读者、目录、变更通知和进程行为。
    @Test
    fun verifyEnvironmentContracts() = runBlocking {
        verifyContracts(listOf("env", "polling"), 24)
    }

    private suspend fun verifyContracts(kinds: List<String>, count: Int) {
        val modules = NodeProject.load(context.assets, "pi-ai")
        val failures = mutableListOf<String>()
        JavaScriptRuntime.connect(context).use { runtime ->
            for (kind in kinds) {
                val directory = Files.createTempDirectory(context.cacheDir.toPath(), "contracts").toFile()
                try {
                    directory.resolve("tmp").mkdir()
                    val options = SessionOptions(
                        modules = modules,
                        fileAccess = FileAccess(directory, writable = true, links = true),
                        childProcessAccess = if (kind == "env" || kind == "polling") commands(directory) else null,
                        timeoutMillis = 180000,
                    )
                    runtime.openSession(options).use { session ->
                        val output = session.execute(
                            """
                            import { checkCases } from './test/conformance.mjs'
                            await checkCases('$kind')
                            """.trimIndent(),
                        )
                        val result = Json.parseToJsonElement(output).jsonObject
                        val failed = result.getValue("failed").jsonObject
                        assertEquals(kind, count, result.getValue("passed").jsonArray.size + failed.size)
                        for ((name, error) in failed) {
                            failures.add("$kind $name\n" + error.jsonPrimitive.content.lineSequence().take(3).joinToString("\n"))
                        }
                    }
                } finally {
                    directory.deleteRecursively()
                }
            }
        }
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
    }

    // 日常回归验证示例的入口和观察器。指定对照批次时逐个创建系统会话，完整结果由设备外的 Node 进程核对。
    @Test
    fun compareExamples() = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai") as NodeProject.Sources
        val ticket = InstrumentationRegistry.getArguments().getString("durableExamples")?.let(UUID::fromString)
        val batch = context.cacheDir.resolve("examples-$ticket")
        JavaScriptRuntime.connect(context).use { runtime ->
            suspend fun execute(body: String, args: String, transport: String, live: JsonObject? = null): JsonObject {
                val directory = Files.createTempDirectory(context.cacheDir.toPath(), "document").toFile()
                try {
                    directory.resolve("tmp").mkdir()
                    modules["example.mjs"] = body
                    val options = if (live == null) SessionOptions(
                        modules = modules,
                        fileAccess = FileAccess(directory, writable = true),
                        childProcessAccess = commands(directory),
                        timeoutMillis = 90000,
                    ) else {
                        val base = live.getValue("baseUrl").jsonPrimitive.content.toHttpUrl()
                        val origin = base.newBuilder().encodedPath("/").build().toString()
                        SessionOptions(
                            modules = modules,
                            networkAccess = NetworkAccess(setOf(origin), retryDefaultTlsSite = true),
                            functions = mapOf("connection" to { live }),
                            timeoutMillis = 180000,
                        )
                    }
                    return runtime.openSession(options).use { session ->
                        val result = session.execute(
                            """
                            import { observe } from './test/examples/observe.mjs'
                            await observe('../../example.mjs', $args, $transport)
                            """.trimIndent(),
                        )
                        Json.parseToJsonElement(result).jsonObject
                    }
                } finally {
                    directory.deleteRecursively()
                }
            }
            val sample = execute(
                """
                import { quickStart } from './quick-start.mjs'
                const reply = await quickStart(process.argv[2])
                process.stdout.write(reply.text)
                """.trimIndent(),
                """["Example"]""",
                "null",
            )
            assertEquals("Echo · Example", sample.getValue("stdout").jsonPrimitive.content)
            if (ticket != null) {
                val results = mutableMapOf<String, JsonObject>()
                val jobs = Json.parseToJsonElement(batch.readText()).jsonArray
                val live = if (InstrumentationRegistry.getArguments().getString("live") == "true") {
                    check(jobs.single().jsonObject.getValue("key").jsonPrimitive.content == "15-real-model")
                    connection(batch)
                } else null
                for (input in jobs) {
                    val job = input.jsonObject
                    val key = job.getValue("key").jsonPrimitive.content
                    try {
                        results[key] = execute(
                            job.getValue("body").jsonPrimitive.content,
                            job.getValue("args").toString(),
                            if (live == null) job["transport"].toString() else "await host.connection()",
                            live,
                        )
                    } catch (error: Exception) {
                        results[key] = buildJsonObject {
                            put("failure", JsonPrimitive(if (live == null) error.message else "Live request failed"))
                        }
                    }
                }
                context.cacheDir.resolve("examples-$ticket.json").writeText(JsonObject(results).toString())
            }
        }
    }
}
