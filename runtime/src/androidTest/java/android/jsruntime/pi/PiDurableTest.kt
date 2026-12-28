package android.jsruntime.pi

import android.app.Instrumentation
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import android.os.Bundle
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class PiDurableTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private fun fixture(name: String) = context.assets.open("pi-fixtures/$name.json").bufferedReader().use {
        Json.parseToJsonElement(it.readText()).jsonObject
    }

    // 实际打开 SQLite 文件，四个独立系统会话对照原生的挂起、只读查看、接续和完整性检查。
    @Test
    fun recoverDefaultWorkerFromSqlite() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-durable").toFile()
        val expected = fixture("sqlite")
        try {
            val options = SessionOptions(
                modules = NodeProject.load(context.assets, "pi-ai"),
                fileAccess = FileAccess(directory, writable = true),
                timeoutMillis = 60000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                suspend fun run(call: String) = runtime.openSession(options).use { session ->
                    val output = session.execute(
                        """
                        import { startSqlite, inspectSqlite, resumeSqlite } from './test/sqlite-recovery.mjs'
                        const file = '/session.sqlite'
                        await $call
                        """.trimIndent(),
                    )
                    Json.parseToJsonElement(output).jsonObject
                }
                val start = run("startSqlite(file)")
                val ticket = start.getValue("ticket")
                assertEquals(expected.getValue("start"), JsonObject(start - "ticket"))
                val file = directory.resolve("session.sqlite")
                assertEquals("SQLite format 3", file.readBytes().decodeToString(0, 15))
                if (InstrumentationRegistry.getArguments().getString("sqlitePeer") == "node") {
                    // 只交换离线样本，分段发送原始数据库，完整长度由接收方核对。
                    fun send(value: String) {
                        InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                            putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nSQLITE $value\n")
                        })
                    }
                    send("ticket ${file.length()} $ticket")
                    file.inputStream().use { input ->
                        val bytes = ByteArray(24 * 1024)
                        var size = input.read(bytes)
                        while (size > 0) {
                            send("data " + Base64.encodeToString(bytes, 0, size, Base64.NO_WRAP))
                            size = input.read(bytes)
                        }
                    }
                }
                assertEquals(expected.getValue("pending"), run("inspectSqlite(file, $ticket)"))
                assertEquals(expected.getValue("resumed"), run("resumeSqlite(file, $ticket)"))
                assertEquals(expected.getValue("completed"), run("inspectSqlite(file, $ticket)"))
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 把原生进程的 SQLite 主文件复制到授权目录，直接交给系统会话恢复默认沙箱的任务。
    @Test
    fun continueNativeSqliteOnAndroid() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "node-sqlite").toFile()
        try {
            context.assets.open("pi-fixtures/sqlite/session.sqlite").use { input ->
                Files.copy(input, directory.resolve("session.sqlite").toPath())
            }
            val ticket = fixture("sqlite/ticket")
            val options = SessionOptions(
                modules = NodeProject.load(context.assets, "pi-ai"),
                fileAccess = FileAccess(directory, writable = true),
                timeoutMillis = 60000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val output = session.execute(
                        """
                        import { resumeSqlite } from './test/sqlite-recovery.mjs'
                        await resumeSqlite('/session.sqlite', $ticket)
                        """.trimIndent(),
                    )
                    assertEquals(fixture("sqlite").getValue("resumed"), Json.parseToJsonElement(output))
                }
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 内存卷不授予宿主目录，从同一个数据库文件重新建立 Harness 和默认 Worker。
    @Test
    fun reopenSqliteInMemoryVolume() = runBlocking {
        val options = SessionOptions(
            modules = NodeProject.load(context.assets, "pi-ai"),
            memoryFileSystem = true,
            timeoutMillis = 60000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val output = session.execute("import { sqliteInMemory } from './test/sqlite-recovery.mjs'; await sqliteInMemory()")
                assertEquals(fixture("sqlite"), Json.parseToJsonElement(output))
            }
        }
    }

    // 对照默认 Worker 沙箱的完整工具、状态、重放和取消流程，核对每个 Worker 的退出回执。
    @Test
    fun compareDefaultWorkerWithNode() = runBlocking {
        val expected = fixture("worker")
        val modules = NodeProject.load(context.assets, "pi-ai") as NodeProject.Sources
        val file = "node_modules/quickjs-wasi/quickjs.wasm"
        val read = modules.wasmFiles.getValue(file)
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val reads = AtomicInteger()
                modules.wasmFiles[file] = {
                    reads.incrementAndGet()
                    read()
                }
                val options = SessionOptions(modules = modules, memoryFileSystem = memory, timeoutMillis = 120000)
                runtime.openSession(options).use { session ->
                    assertEquals(0, reads.get())
                    val output = session.execute("import { workerFixture } from './test/durable.mjs'; await workerFixture()")
                    val result = Json.parseToJsonElement(output).jsonObject
                    assertEquals(expected.keys, result.keys)
                    for ((key, value) in expected) assertEquals("$key memory=$memory", value, result[key])
                    assertEquals(1, reads.get())
                }
            }
        }
    }

    // 默认线程沙箱传递模块和中断标记，独立沙箱在本地 Worker 内使用官方加载器。
    @Test
    fun compareWorkerSandboxesWithNode() = runBlocking {
        val options = SessionOptions(modules = NodeProject.load(context.assets, "pi-ai"), timeoutMillis = 30000)
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val nativeWorker = session.execute(
                    """
                    import { CodemodeSandbox } from '@earendil-works/pi-codemode'
                    const sandbox = new CodemodeSandbox()
                    let result
                    try {
                      result = await sandbox.execute('return 6 * 7')
                    } finally {
                      await sandbox.close()
                    }
                    result.ok ? result.value : [result.error.kind, result.error.message]
                    """.trimIndent(),
                )
                assertEquals("42", nativeWorker)
                val isolated = session.execute("import { isolatedFixture } from './test/durable.mjs'; await isolatedFixture()")
                assertEquals(fixture("isolated"), Json.parseToJsonElement(isolated))
            }
        }
    }

    // 普通工具不读取 QuickJS。对照原生 Node.js 的内置沙箱、分支状态、逆序回包、取消和异常恢复。
    @Test
    fun compareDurableWithNode() = runBlocking {
        val expected = fixture("durable")
        val modules = NodeProject.load(context.assets, "pi-ai") as NodeProject.Sources
        val name = "node_modules/quickjs-wasi/quickjs.wasm"
        val load = modules.wasmFiles.getValue(name)
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val reads = AtomicInteger()
                modules.wasmFiles[name] = {
                    reads.incrementAndGet()
                    load()
                }
                val options = SessionOptions(modules = modules, memoryFileSystem = memory, timeoutMillis = 30000)
                runtime.openSession(options).use { session ->
                    val plain = session.execute("import { durableDemo } from './durable.mjs'; await durableDemo()")
                    assertEquals(expected.getValue("plain"), Json.parseToJsonElement(plain))
                    assertEquals(0, reads.get())
                    val output = session.execute("import { durableFixtures } from './test/durable.mjs'; await durableFixtures()")
                    val actual = Json.parseToJsonElement(output).jsonObject
                    assertEquals(expected.keys, actual.keys)
                    for ((key, value) in expected) assertEquals("$key memory=$memory", value, actual[key])
                    assertEquals(1, reads.get())
                    val edited = session.execute(
                        """
                        import { codeModeDemo } from './codemode.mjs'
                        const result = await codeModeDemo('text(await tools.multiply({ a: 8, b: 9 }))')
                        result.answer
                        """.trimIndent(),
                    )
                    assertEquals("72", edited)
                    assertEquals(1, reads.get())
                }
            }
        }
    }

    // 每一步使用新的系统 isolate。只读查看保留残行，重新打开后继续之前的工具任务，已执行的乘法不能重做。
    @Test
    fun recoverCodeModeFromDisk() = runBlocking {
        val reference = fixture("recovery")
        val modules = NodeProject.load(context.assets, "pi-ai")
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "recovery").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                suspend fun execute(script: String, writable: Boolean = false): JsonObject {
                    val options = SessionOptions(
                        modules = modules,
                        fileAccess = FileAccess(directory, writable = writable),
                        timeoutMillis = 30000,
                    )
                    return runtime.openSession(options).use { session ->
                        Json.parseToJsonElement(session.execute(script)).jsonObject
                    }
                }
                val start = execute("import { park } from './recovery.mjs'; await park('/state')", writable = true)
                val ticket = start.getValue("ticket")
                assertEquals(reference.getValue("start"), JsonObject(start - "ticket"))
                if (InstrumentationRegistry.getArguments().getString("recoveryPeer") == "node") {
                    // 仅导出本次测试生成的离线算术任务日志，供原生进程接续。
                    fun send(name: String, data: ByteArray) {
                        val content = Base64.encodeToString(data, Base64.NO_WRAP)
                        InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                            putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nRECOVERY $name $content\n")
                        })
                    }
                    send("ticket.json", ticket.toString().encodeToByteArray())
                    for (file in directory.resolve("state").listFiles().orEmpty()) {
                        if (file.extension == "jsonl") send(file.name, file.readBytes())
                    }
                }
                val log = directory.resolve("state/main.jsonl")
                log.appendText("""{"torn":""")
                val torn = log.readBytes()
                val observe = "import { observe } from './test/recovery.mjs'; await observe('/state', $ticket)"
                assertEquals(reference.getValue("pending"), execute(observe))
                assertArrayEquals(torn, log.readBytes())
                val resumed = execute(
                    "import { resume } from './recovery.mjs'; await resume('/state', $ticket)",
                    writable = true,
                )
                assertEquals(reference.getValue("resumed"), resumed)
                log.forEachLine { assertEquals(JsonPrimitive("commit"), Json.parseToJsonElement(it).jsonObject["type"]) }
                assertEquals(reference.getValue("completed"), execute(observe))
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 直接载入原生 Node.js 在工具挂起时生成的完整日志，验证代码重放与持久化格式可以跨端恢复。
    @Test
    fun resumeNodeLogOnAndroid() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "nativeLog").toFile()
        try {
            val state = directory.resolve("state")
            state.mkdir()
            val snapshot = "pi-fixtures/recovery/state"
            for (file in context.assets.list(snapshot).orEmpty()) {
                context.assets.open("$snapshot/$file").use { input -> Files.copy(input, state.resolve(file).toPath()) }
            }
            val ticket = fixture("recovery/ticket")
            val options = SessionOptions(
                modules = NodeProject.load(context.assets, "pi-ai"),
                fileAccess = FileAccess(directory, writable = true),
                timeoutMillis = 30000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val output = session.execute("import { resume } from './recovery.mjs'; await resume('/state', $ticket)")
                    assertEquals(fixture("recovery").getValue("resumed"), Json.parseToJsonElement(output))
                }
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 内存卷在单个系统会话中反复开关日志，不依赖宿主文件权限。
    @Test
    fun recoverCodeModeInMemory() = runBlocking {
        val options = SessionOptions(
            modules = NodeProject.load(context.assets, "pi-ai"),
            memoryFileSystem = true,
            timeoutMillis = 30000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val output = session.execute("import { reopenInMemory } from './test/recovery.mjs'; await reopenInMemory()")
                assertEquals(fixture("recovery"), Json.parseToJsonElement(output))
            }
        }
    }
}
