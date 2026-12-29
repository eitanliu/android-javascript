package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.process.ScriptCommand
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class NodeStorageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "node-storage-").toFile()
    private val state = root.resolve("state")
    private val memory = NodeStorage(NodeStorage.Mode.Memory)

    // 仅清理本用例创建的目录。
    @After
    fun cleanUp() {
        root.deleteRecursively()
    }

    // 同步目录重建后保留文件内容、权限和改名结果，真实工作目录仍通过异步文件接口读写。
    @Test
    fun reopenSnapshotWithLiveWorkspace() = runBlocking {
        val work = root.resolve("work").apply { mkdir() }
        val snapshot = root.resolve("private/state.json")
        val modules = NodeProject.Sources(emptyMap()).apply {
            resourceFiles["settings.json"] = { """{"value":42}""".encodeToByteArray() }
            this["settings.mjs"] = """
                import {readFileSync} from 'node:fs'
                export function settings() { return JSON.parse(readFileSync('/settings.json', 'utf8')) }
                export function useSettings(value = settings()) { return value.value }
            """.trimIndent()
        }
        fun options() = SessionOptions(
            modules = modules,
            fileAccess = FileAccess(work, writable = true),
            fileMount = "/work",
            fileMounts = mapOf("/state" to NodeStorage.openSnapshot(snapshot)),
            preserveMemoryFileCalls = true,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options()).use { session ->
                assertEquals("42", session.execute(
                    """
                    const fs = require('node:fs')
                    await fs.promises.readFile('/settings.json')
                    const {useSettings} = await import('./settings.mjs')
                    fs.mkdirSync('/state/folder')
                    fs.writeFileSync('/state/tmp', Buffer.from([0, 255]), { mode: 0o600 })
                    fs.renameSync('/state/tmp', '/state/folder/value')
                    await fs.promises.writeFile('/work/live', String(useSettings()))
                    useSettings()
                    """.trimIndent(),
                ))
            }
            assertEquals("42", work.resolve("live").readText())
            work.resolve("live").writeText("fresh")
            runtime.openSession(options()).use { session ->
                assertEquals("""["00ff",384,false,"fresh"]""", session.execute(
                    """
                    const fs = require('node:fs')
                    const file = '/state/folder/value'
                    const data = [fs.readFileSync(file).toString('hex'), fs.statSync(file).mode & 511,
                        fs.existsSync('/state/tmp'), await fs.promises.readFile('/work/live', 'utf8')]
                    fs.rmSync('/state/folder', { recursive: true })
                    data
                    """.trimIndent(),
                ))
            }
            runtime.openSession(options()).use { session ->
                assertEquals("false", session.execute("require('fs').existsSync('/state/folder')"))
            }
        }
    }

    // 不完整的快照和越出挂载点的名称都不能覆盖原来的宿主文件。
    @Test
    fun rejectInvalidSnapshot() {
        for (data in listOf("{", """{"../outside":{"mode":33152,"data":""}}""")) {
            state.writeText(data)
            assertTrue(runCatching { NodeStorage.openSnapshot(state) }.isFailure)
            assertEquals(data, state.readText())
        }
    }

    // 同一个文件的两个打开实例互斥，关闭后另一个实例可取得锁，未授权的会话不提供锁函数。
    @Test
    fun lockMemoryFileByOpenDescriptor() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(memoryFileSystem = true, memoryFileLocks = true)
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const fs = require('node:fs/promises')
                    const first = await fs.open('/file', 'w')
                    const next = await fs.open('/file', 'r')
                    await host.tryLockExclusive(first.fd)
                    const conflict = await host.tryLockExclusive(next.fd).then(() => false,
                        e => e.code === 'EAGAIN' && e.errno > 0 && e.syscall === 'flock')
                    await first.close()
                    await host.tryLockExclusive(next.fd)
                    await next.close()
                    conflict
                    """.trimIndent(),
                )
                assertEquals("true", result)
            }
            runtime.openSession(SessionOptions(memoryFileSystem = true)).use {
                assertEquals("undefined", it.evaluate("typeof host.tryLockExclusive"))
            }
        }
    }

    // 未修改的 WASM 不进入持久内存卷。改名过程中收到的旧写入回执不能让子文件回到原目录。
    @Test
    fun preserveEditsWithoutCachingProjectResources() = runBlocking {
        val modules = NodeProject.Sources(emptyMap())
        var reads = 0
        modules.wasmFiles["assets/part.wasm"] = { (++reads).toString().encodeToByteArray() }
        val options = SessionOptions(modules = modules, fileAccess = memory.writableDirectory(state))
        val read = "await require('node:fs/promises').readFile('/assets/part.wasm', 'utf8')"
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                assertEquals(0, reads)
                assertEquals("1", session.execute(read))
                session.execute(
                    """
                    const fs = require('node:fs')
                    fs.mkdirSync('/before')
                    fs.writeFileSync('/before/data', 'hello')
                    await Promise.resolve()
                    fs.renameSync('/before', '/after')
                    """.trimIndent(),
                )
            }
            assertNull(memory.read(state.resolve("assets/part.wasm")))
            runtime.openSession(options).use { session ->
                assertEquals("2", session.execute(read))
                assertEquals("false", session.execute("require('node:fs').existsSync('/before')"))
                assertEquals("hello", session.execute("require('node:fs').readFileSync('/after/data', 'utf8')"))
                session.execute("require('node:fs').writeFileSync('/assets/part.wasm', 'changed')")
            }
            runtime.openSession(options).use { session ->
                assertEquals("changed", session.execute(read))
                assertEquals(2, reads)
            }
        }
    }

    // 同一份脚本在两种存储中分别打开原路径，验证普通文件、SQLite 提交、回滚与重新打开。
    @Test
    fun reopenByStorage() = runBlocking {
        val source = """
            const { DatabaseSync } = require('node:sqlite')
            const fs = require('node:fs')
            const db = new DatabaseSync('/test.sqlite')
            db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS items(n INTEGER)')
            db.prepare('INSERT INTO items VALUES(?)').run(Number(await host.n()))
            db.exec('BEGIN; INSERT INTO items VALUES(100); ROLLBACK')
            const sum = db.prepare('SELECT SUM(n) AS n FROM items').get().n
            db.close()
            fs.appendFileSync('/notes', String(sum) + '\n')
            fs.readFileSync('/notes', 'utf8')
        """.trimIndent()
        suspend fun append(store: NodeStorage, value: Int) = JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(
                fileAccess = store.writableDirectory(state),
                functions = mapOf("n" to { JsonPrimitive(value) }),
            )
            runtime.openSession(options).use { it.execute(source) }
        }
        assertEquals("6\n", append(memory, 6))
        assertFalse(state.exists())
        assertEquals("9\n", append(NodeStorage.Disk, 9))
        assertEquals("6\n42\n", append(memory, 36))
        assertEquals("9\n10\n", append(NodeStorage.Disk, 1))
        assertEquals("9\n10\n", state.resolve("notes").readText())
        assertEquals("6\n42\n", memory.read(state.resolve("notes"))?.decodeToString())
        assertEquals("SQLite format 3", memory.read(state.resolve("test.sqlite"))?.decodeToString(0, 15))
        assertNull(NodeStorage(NodeStorage.Mode.Memory).read(state.resolve("notes")))
    }

    // 只替换存储实例，两种挂载均不需要调用方手动启用内存卷，工作目录始终实时读写。
    @Test
    fun selectMountedDirectory() = runBlocking {
        val work = root.resolve("work").apply { mkdir() }
        JavaScriptRuntime.connect(context).use { runtime ->
            for ((index, store) in listOf(NodeStorage.Disk, memory, NodeStorage.Disk, memory).withIndex()) {
                val options = SessionOptions(
                    fileMount = "/work",
                    fileAccess = FileAccess(work, writable = true),
                    fileMounts = mapOf("/data" to store.writableDirectory(state)),
                )
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs/promises')
                        await fs.appendFile('/data/notes', '$index')
                        await fs.appendFile('/work/notes', '$index')
                        await fs.readFile('/data/notes', 'utf8')
                        """.trimIndent(),
                    )
                    assertEquals(listOf("0", "1", "02", "13")[index], result)
                }
            }
        }
        assertEquals("0123", work.resolve("notes").readText())
        assertEquals("02", state.resolve("notes").readText())
    }

    // 显式授权子会话的子目录可复用，不能取得上级文件。
    @Test
    fun shareGrantedChildDirectory() = runBlocking {
        val home = root.resolve("home").apply { mkdir() }
        val child = state.resolve("child")
        val source = """
            const fs = require('node:fs')
            const note = fs.readFileSync('/data/note', 'utf8')
            fs.appendFileSync('/data/note', '-reply')
            process.send([note, fs.existsSync('/private')])
            process.disconnect()
        """.trimIndent()
        JavaScriptRuntime.connect(context).use { runtime ->
            val children = runtime.scriptProcesses { request ->
                if (!request.ipc || request.arguments != listOf("./child.cjs")) return@scriptProcesses null
                ScriptCommand(
                    arguments = request.arguments,
                    modules = mapOf("child.cjs" to source),
                    ipc = true,
                    fileMounts = mapOf("/data" to memory.writableDirectory(child)),
                )
            }
            val options = SessionOptions(
                fileMounts = mapOf(
                    "/state" to memory.writableDirectory(state),
                    "/home" to FileAccess(home, writable = true),
                ),
                childProcessAccess = children,
                timeoutMillis = 20000,
            )
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const fs = require('node:fs')
                    fs.writeFileSync('/home/work', 'real')
                    fs.writeFileSync('/state/private', 'parent')
                    fs.mkdirSync('/state/child')
                    fs.writeFileSync('/state/child/note', 'te')
                    await Promise.resolve()
                    fs.appendFileSync('/state/child/note', 'st')
                    const { once } = require('node:events')
                    const child = require('node:child_process').fork('./child.cjs')
                    const closed = once(child, 'close')
                    const [message] = await once(child, 'message')
                    ;[message, await closed]
                    """.trimIndent(),
                )
                assertEquals("""[["test",false],[0,null]]""", result)
            }
            assertFalse(state.exists())
            assertEquals("real", home.resolve("work").readText())
            home.resolve("work").writeText("changed")
            runtime.openSession(options).use { session ->
                val source = """
                    const fs = require('node:fs')
                    fs.readFileSync('/state/child/note', 'utf8') + ':' + fs.readFileSync('/home/work', 'utf8')
                """.trimIndent()
                assertEquals("test-reply:changed", session.execute(source))
            }
        }
    }

    // 同一文件发生冲突时，旧会话收到错误，其他已提交版本和磁盘文件不被覆盖。
    @Test
    fun rejectStaleWrites() = runBlocking {
        val options = SessionOptions(fileAccess = memory.writableDirectory(state))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                memory.write(state.resolve("new"), "external".encodeToByteArray())
                val error = runCatching {
                    session.execute("require('node:fs').writeFileSync('/new', 'stale')")
                }.exceptionOrNull()
                assertTrue(error?.message.orEmpty().contains("EBUSY"))
            }
        }
        assertEquals("external", memory.read(state.resolve("new"))?.decodeToString())
        assertFalse(state.exists())
    }
}
