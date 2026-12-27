package com.eitanliu.javascript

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

    // 实盘工作目录始终实时读写。显式授权子会话的子目录可复用，不能取得上级文件。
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
                    fs.writeFileSync('/state/child/note', 'test')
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
