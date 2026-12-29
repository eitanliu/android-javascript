package android.jsruntime.process

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class ScriptIpcTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 子脚本只看到单独授权的挂载目录，自己的内存文件和父端的磁盘文件彼此隔离。
    @Test
    fun authorizeChildVolume() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "command-").toFile()
        try {
            val child = dir.resolve("child").apply { mkdir() }
            File(dir, "private.txt").writeText("parent")
            File(child, "note.txt").writeText("shared")
            val source = """
                import fs from 'node:fs/promises'
                await fs.writeFile('/tmp/local', 'memory')
                await fs.appendFile('/data/note.txt', '-child')
                const parent = await fs.readFile('/data/../private.txt').catch(error => error.code)
                process.send([parent, await fs.readFile('/data/note.txt', 'utf8')])
                process.disconnect()
            """.trimIndent()
            JavaScriptRuntime.connect(context).use { runtime ->
                val access = runtime.scriptProcesses { request ->
                    if (request.ipc && request.arguments == listOf("./command.mjs")) {
                        ScriptCommand(
                            arguments = request.arguments,
                            modules = mapOf("command.mjs" to source),
                            ipc = true,
                            memoryFileSystem = true,
                            fileAccess = FileAccess(child, writable = true),
                            fileMount = "/data",
                        )
                    } else null
                }
                val options = SessionOptions(fileAccess = FileAccess(dir), childProcessAccess = access, timeoutMillis = 20000)
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { once } = require('node:events')
                        const child = require('node:child_process').fork('./command.mjs')
                        const closed = once(child, 'close')
                        const [message] = await once(child, 'message')
                        ;[message, await closed]
                        """.trimIndent(),
                    )
                    assertEquals("""[["ENOENT","shared-child"],[0,null]]""", result)
                }
            }
            assertEquals("shared-child", File(child, "note.txt").readText())
            assertEquals(listOf("note.txt"), child.list()?.toList())
        } finally {
            dir.deleteRecursively()
        }
        Unit
    }

    private fun startFrame(clusterId: Int? = null) = buildJsonArray {
        add("start")
        add(
            buildJsonObject {
                put("file", "/android-javascript")
                put("args", buildJsonArray { add("./child.cjs") })
                put("cwd", "/")
                put("env", buildJsonObject {})
                put("detached", false)
                put("stdio", JsonArray(listOf("pipe", "pipe", "pipe", "ipc").map(::JsonPrimitive)))
                put("serialization", "advanced")
                if (clusterId != null) put("clusterId", clusterId)
            },
        )
    }

    // 普通命令授权器、拒绝的脚本和未显式批准 IPC 的旧授权器都不能进入系统命令分支。
    @Test
    fun neverFallBackToSystemCommands() = runBlocking {
        val attempts = AtomicInteger()
        val system = ChildProcessAccess {
            attempts.incrementAndGet()
            null
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            val denied = runtime.scriptProcesses(system) { null }
            val previous = runtime.scriptProcesses(system) { request ->
                assertTrue(request.ipc)
                assertEquals("advanced", request.serialization)
                assertEquals(7, request.clusterId)
                ScriptCommand(request.arguments)
            }
            for (access in listOf(system, denied, previous)) {
                SessionChildren(access).use { commands ->
                    val failure = runCatching { commands.perform(1, startFrame(7)) }.exceptionOrNull()
                    assertTrue(failure is SecurityException)
                }
            }
        }
        assertEquals(0, attempts.get())
    }

    // 同时启动两个独立的脚本命令，确认环境与宿主能力不继承，断开之前排队的消息逐条交付。
    @Test
    fun isolateChannelsAndDrainBeforeClose() = runBlocking {
        val script = """
            const id = process.argv[2]
            process.once('message', message => {
              process.send([id, message, typeof globalThis.host?.probe, process.env.PARENT_ONLY ?? null])
              for (let n = 0; n < 24; n++) process.send([id, n])
              process.disconnect()
            })
        """.trimIndent()
        val calls = AtomicInteger()
        JavaScriptRuntime.connect(context).use { runtime ->
            val access = runtime.scriptProcesses { request ->
                val allowed = request.file == "/android-javascript" && request.cwd == "/" && !request.detached &&
                    request.stdio == listOf("pipe", "pipe", "pipe", "ipc") && request.serialization == "json" &&
                    request.clusterId == null && request.arguments.size == 2 && request.arguments.first() == "./child.cjs" &&
                    request.arguments.last() in listOf("one", "two") && request.environment == mapOf("PARENT_ONLY" to "private")
                if (allowed) {
                    calls.incrementAndGet()
                    ScriptCommand(request.arguments, modules = mapOf("child.cjs" to script), ipc = true)
                } else null
            }
            val options = SessionOptions(
                functions = mapOf("probe" to { JsonNull }),
                childProcessAccess = access,
                timeoutMillis = 20000,
            )
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const { fork } = require('node:child_process')
                    const { once } = require('node:events')
                    await Promise.all(['one', 'two'].map(async id => {
                      const child = fork('./child.cjs', [id], {
                        silent: true, cwd: '/', execArgv: [], env: { PARENT_ONLY: 'private' },
                      })
                      const seen = []
                      const closed = once(child, 'close')
                      child.on('message', frame => seen.push(frame))
                      child.send('parent-' + id)
                      const [code] = await closed
                      assert.equal(code, 0)
                      assert.deepEqual(seen.shift(), [id, 'parent-' + id, 'undefined', null])
                      assert.deepEqual(seen, Array.from({ length: 24 }, (_, n) => [id, n]))
                      assert.equal(child.connected, false)
                    }))
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
                assertEquals(2, calls.get())
            }
        }
    }

    // 在父级仍等待消息时主动释放命令，必须唤醒接收端，不让新命令取得旧帧。
    @Test
    fun releasePendingReceive() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            val access = runtime.scriptProcesses { request ->
                if (request.ipc && request.arguments == listOf("./child.cjs")) {
                    ScriptCommand(request.arguments, mapOf("child.cjs" to "process.on('message', () => {})"), ipc = true)
                } else null
            }
            SessionChildren(access, this).use { commands ->
                withTimeout(10000) {
                    commands.perform(1, startFrame())
                    val receive = JsonArray(listOf(JsonPrimitive("ipcReceive"), JsonPrimitive(1)))
                    val waiting = async(start = CoroutineStart.UNDISPATCHED) { commands.perform(2, receive) }
                    assertTrue(waiting.isActive)
                    commands.perform(3, JsonArray(listOf(JsonPrimitive("release"), JsonPrimitive(1))))
                    assertEquals(JsonNull, waiting.await())
                    assertEquals(JsonNull, commands.perform(4, receive))
                }
            }
        }
    }
}
