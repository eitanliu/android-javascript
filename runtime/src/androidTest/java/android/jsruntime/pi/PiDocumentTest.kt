package android.jsruntime.pi

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.storage.FileAccess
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
            "cat file",
            "cat /tmp/1gb.txt",
            "ls",
            "pwd",
            "echo venv: \$VIRTUAL_ENV",
            "source .venv/bin/activate\necho venv: \$VIRTUAL_ENV",
            "printf out; printf err >&2; printf more",
            "printf x > made.txt; exit 3",
            "printf ok",
            "printf out",
            "printf short",
            "printf 12345678901234567890",
            "printf 12345678901234567890; sleep 5",
            "printf '\\360\\237'; sleep 0.1; printf '\\230\\200'",
            "printf '\\146\\200\\000\\157'",
            "head -c 500000 /dev/zero | tr '\\000' x",
            "touch started; sleep 60",
            "sleep 5",
            "exit 7",
            "kill -9 \$\$",
            "printf '%020d' 0 | tr 0 a; (sleep 0.2; printf '%01000d' 0 | tr 0 b) &",
            "i=1; while [ \$i -le 15000 ]; do echo line-\$i; i=\$((i+1)); done",
            "printf bad; exit 4",
            "echo started; sleep 30",
            "i=1; while [ \$i -le 3000 ]; do echo line-\$i; i=\$((i + 1)); done; exit 7",
            "i=1; while [ \$i -le 3000 ]; do echo \$i; i=\$((i + 1)); done; exit 7",
            "printf out; printf err >&2",
            "printf failed; exit 7",
            "value=hello\nprintf \$value",
            "i=1; while [ \$i -le 3000 ]; do echo line-\$i; i=\$((i + 1)); done",
            "i=1; while [ \$i -le 20 ]; do echo line-\$i; i=\$((i + 1)); done",
            "printf 'a\\nb\\n'",
            "printf small",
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
        val base = root.canonicalFile
        val cwd = File(request.cwd)
        val directory = if (cwd.startsWith(base)) cwd.canonicalFile else base.resolve(request.cwd.removePrefix("/")).canonicalFile
        if (!directory.startsWith(base)) return@ChildProcessAccess null
        val environment = request.environment
        val configured = if (args.size == 2 && args[0] == "-c") when (args[1]) {
            "prefix=ready\n:\n: > prepared-cwd\n" +
                "printf '%s:%s:%s' \"\$prefix\" \"\${PI_BASH_PREPARE_INHERITED-}\" \"\$PI_BASH_PREPARE_EXPLICIT\"\n" +
                "printf ':%s' \"\$PWD\"" -> environment == mapOf("PI_BASH_PREPARE_EXPLICIT" to "explicit")
            "printf '%s' \"\$NODE_ENV_TEST\" > cwd-marker.txt; printf '%s:%s' \"\$PWD\" \"\$NODE_ENV_TEST\"" ->
                environment == mapOf("NODE_ENV_TEST" to "ok")
            "printf '%s:%s|%s|%s' \"\${PI_SESSION_FILE+x}\" \"\${PI_SESSION_FILE-}\" \"\$PI_CODING_AGENT\" \"\$PI_NODE_ENV_PRESERVED_TEST\"" ->
                environment.size == 3 && environment["PI_CODING_AGENT"] == "true" &&
                    environment["PI_NODE_ENV_PRESERVED_TEST"] == "preserved" &&
                    environment["PI_SESSION_FILE"] in listOf("/stale/parent.jsonl", "", "/sessions/current.jsonl")
            "printf '%s:%s:%s' \"\${PI_NODE_ENV_INHERITED_TEST-}\" \"\${PI_NODE_ENV_CONFIGURED_TEST-}\" \"\${PI_NODE_ENV_EXPLICIT_TEST-}\"" ->
                environment == mapOf("PI_NODE_ENV_EXPLICIT_TEST" to "explicit")
            else -> false
        } else false
        if (!configured && environment.isNotEmpty()) return@ChildProcessAccess null
        val pipe = args.singleOrNull()?.takeIf {
            it.matches(Regex("/tmp/pi-durable-env-(?:readers-[A-Za-z0-9]{6}|[0-9]+-[a-z0-9]+)/pipe"))
        }
        val arguments = if (request.file == "mkfifo" && pipe != null) {
            val target = base.resolve(pipe.removePrefix("/")).canonicalFile
            if (!target.startsWith(base)) return@ChildProcessAccess null
            listOf(target.path)
        } else args
        val program = when {
            request.file == "sh" && (shell || configured) && request.stdio == listOf("ignore", "pipe", "pipe") -> "/system/bin/sh"
            request.file == "which" && args == listOf("bash") && request.stdio == listOf("ignore", "pipe", "ignore") -> "/system/bin/which"
            request.file == "git" && args == listOf("status", "--porcelain=v2", "-z") &&
                request.stdio == listOf("ignore", "pipe", "pipe") -> "/system/bin/git"
            request.file == "mkfifo" && pipe != null && request.stdio == listOf("pipe", "pipe", "pipe") -> "/system/bin/mkfifo"
            else -> return@ChildProcessAccess null
        }
        ProcessBuilder(listOf(program) + arguments).directory(directory).apply {
            environment().clear()
            environment().putAll(request.environment)
            environment()["PATH"] = "/system/bin"
        }
    }

    // 在未注入浏览器存储的系统会话中观察实际环境，验证命令清理和 WASM 实例空闲释放。
    @Test
    fun verifyExecutionEnvironment() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "execution").toFile()
        try {
            directory.resolve("tmp").mkdir()
            val options = SessionOptions(
                modules = NodeProject.load(context.assets, "pi-ai"),
                fileAccess = FileAccess(directory, writable = true),
                childProcessAccess = commands(directory),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val output = session.execute(
                        """
                        import { commandOutput, environment, imageLifetime } from './test/environment.mjs'
                        const assert = require('node:assert/strict')
                        assert.deepEqual(await commandOutput('/'), {
                          text: '😀', bytes: [102, 128, 0, 111], size: 500000, uniform: true,
                        })
                        ;({ ...await environment('/'), drops: await imageLifetime() })
                        """.trimIndent(),
                    )
                    val result = Json.parseToJsonElement(output).jsonObject
                    assertEquals("137", result.getValue("exit").jsonPrimitive.content)
                    assertEquals("2", result.getValue("drops").jsonPrimitive.content)
                    assertEquals("IndexedDB is not available", result.getValue("database").jsonPrimitive.content)
                    assertEquals("undefined", result.getValue("listFiles").jsonPrimitive.content)
                    val git = result.getValue("git")
                    if (File("/system/bin/git").canExecute()) {
                        assertEquals("128", git.jsonObject.getValue("code").jsonPrimitive.content)
                    } else assertEquals("spawn_error", git.jsonPrimitive.content)
                }
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 在独立会话加载截断工具前移除全局 Buffer，检查孤立代理项、跨字节字符及截断边界。
    @Test
    fun truncateWithoutBuffer() = runBlocking {
        val options = SessionOptions(modules = NodeProject.load(context.assets, "pi-ai"), timeoutMillis = 15000)
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val output = session.execute(
                    """
                    Reflect.deleteProperty(globalThis, 'Buffer')
                    const { truncateHead, utf8ByteLength } = await import('./node_modules/@earendil-works/pi-durable/dist/truncate.js')
                    const inputs = ['', 'ascii', 'é', '中', '🙂', '\ud83d', '\ude42', 'a\ud83d\ude42b', '\u07ff\u0800\uffff']
                    const head = truncateHead('aé🙂\nb', { maxBytes: 7, maxLines: 10 })
                    ;['Buffer' in globalThis, inputs.map(utf8ByteLength), head.content, head.outputBytes, head.truncatedBy]
                    """.trimIndent(),
                )
                assertEquals("""[false,[0,5,2,3,4,3,3,6,8],"aé🙂",7,"bytes"]""", output)
            }
        }
    }

    // 在单独设置 128 MiB 堆的系统 isolate 中运行图片工具的三兆字节编码检查。
    @Test
    fun encodeImageWithinHeap() = runBlocking {
        val options = SessionOptions(
            modules = NodeProject.load(context.assets, "pi-ai"),
            heapBytes = 128L * 1024 * 1024,
            timeoutMillis = 30000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val output = session.execute(
                    """
                    import { toBase64 } from './node_modules/@earendil-works/pi-durable/dist/tools/image-processor.js'
                    const data = Uint8Array.from({ length: 3147295 }, (_, index) => index * 37 % 256)
                    toBase64(data) === Buffer.from(data).toString('base64')
                    """.trimIndent(),
                )
                assertEquals("true", output)
            }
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
            suspend fun execute(
                body: String,
                args: String,
                transport: String,
                live: JsonObject? = null,
                exclude: String? = null,
                worker: String? = null,
                exposeRealPaths: Boolean = false,
                changeMode: Boolean = false,
                suite: String? = null,
                fixtures: JsonObject? = null,
            ): JsonObject {
                val directory = Files.createTempDirectory(context.cacheDir.toPath(), "document").toFile()
                try {
                    directory.resolve("tmp").mkdir()
                    val project = if (exclude == null && worker == null && fixtures == null) modules else {
                        val prefix = exclude?.let { "node_modules/$it/" }
                        NodeProject.Sources(emptyMap()).apply {
                            putAll(modules.filterKeys { prefix == null || !it.startsWith(prefix) })
                            wasmFiles.putAll(modules.wasmFiles.filterKeys { prefix == null || !it.startsWith(prefix) })
                        }
                    }
                    project["example.mjs"] = body
                    if (worker != null) project["image-worker.mjs"] = worker
                    fixtures?.forEach { (file, data) ->
                        check(file == "delete-buffer.mjs" || file == "utf8-byte-length-without-buffer.mjs")
                        project["fixtures/$file"] = data.jsonPrimitive.content
                    }
                    val options = if (live == null) SessionOptions(
                        modules = project,
                        fileAccess = FileAccess(
                            directory,
                            writable = true,
                            links = true,
                            changeMode = changeMode,
                            exposeRealPaths = exposeRealPaths,
                        ),
                        childProcessAccess = documentCommands(runtime, project, suite, directory, commands(directory)),
                        timeoutMillis = 180000,
                    ) else {
                        val base = live.getValue("baseUrl").jsonPrimitive.content.toHttpUrl()
                        val origin = base.newBuilder().encodedPath("/").build().toString()
                        SessionOptions(
                            modules = project,
                            networkAccess = NetworkAccess(setOf(origin), retryDefaultTlsSite = true),
                            functions = mapOf("connection" to { live }),
                            timeoutMillis = 180000,
                        )
                    }
                    return runtime.openSession(options).use { session ->
                        // 与原生测试进程一样提供真实的命令搜索目录。测试会保存并写回 PATH。
                        if (suite == "env-node") session.execute("process.env.PATH = '/system/bin'")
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
                            job["exclude"]?.jsonPrimitive?.content,
                            job["worker"]?.jsonPrimitive?.content,
                            exposeRealPaths = key == "tools" || key == "env-node",
                            changeMode = key == "env-node",
                            suite = key,
                            fixtures = job["fixtures"]?.jsonObject,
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
