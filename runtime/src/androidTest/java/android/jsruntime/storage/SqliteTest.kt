package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SqliteTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 两个挂载可使用同名文件和独立句柄。脚本返回后的提交仍要落盘，并能在新系统会话读取。
    @Test
    fun mountAndRestoreDatabase() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-mount-").toFile()
        val home = File(root, "home").apply { mkdir() }
        val state = File(root, "state").apply { mkdir() }
        val db = File(state, "data.sqlite")
        val options = SessionOptions(
            memoryFileSystem = true,
            fileMounts = mapOf(
                "/home" to FileAccess(home, writable = true),
                "/state" to FileAccess(state, writable = true, changeMode = true),
            ),
            synchronousDatabases = setOf("/state/data.sqlite"),
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs')
                        const { DatabaseSync } = require('node:sqlite')
                        const a = fs.openSync('/home/notes', 'w')
                        const b = fs.openSync('/state/notes', 'w')
                        require('assert/strict').notEqual(a, b)
                        fs.writeSync(a, 'home')
                        fs.writeSync(b, 'state')
                        fs.closeSync(a)
                        fs.closeSync(b)
                        const file = '/state/data.sqlite'
                        const database = new DatabaseSync(file)
                        const inspect = Function('fs','file','return fs.existsSync(file)')
                        const exists = inspect(fs, file)
                        setTimeout(() => {
                          database.exec('CREATE TABLE items(name); INSERT INTO items VALUES(42)')
                          database.close()
                        }, 80)
                        exists
                        """.trimIndent(),
                    )
                    assertEquals("true", result)
                    assertEquals("home", File(home, "notes").readText())
                    assertEquals("state", File(state, "notes").readText())
                    withTimeout(10000) {
                        while (db.length() < 8192L) delay(20)
                    }
                }
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        const db = new DatabaseSync('/state/data.sqlite', {readOnly:true})
                        const result = db.prepare('SELECT name FROM items').get()
                        db.close()
                        result.name
                        """.trimIndent(),
                    )
                    assertEquals("42", result)
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 服务回调写盘遇到外部修改时只报告一次，另一挂载的文件仍能正常使用。
    @Test
    fun recoverFromMountedWriteConflict() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-conflict-").toFile()
        val data = root.resolve("data").apply { mkdir() }
        val work = root.resolve("work").apply { mkdir() }
        val options = SessionOptions(
            memoryFileSystem = true,
            fileMounts = mapOf(
                "/data" to FileAccess(data, writable = true),
                "/work" to FileAccess(work, writable = true),
            ),
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    session.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        globalThis.connection = new DatabaseSync('/data/test.sqlite')
                        connection.exec('CREATE TABLE items(id INTEGER)')
                        """.trimIndent(),
                    )
                    runtime.openSession(options).use { other ->
                        other.execute(
                            """
                            const { DatabaseSync } = require('node:sqlite')
                            const db = new DatabaseSync('/data/test.sqlite')
                            db.exec('INSERT INTO items VALUES(1)')
                            db.close()
                            """.trimIndent(),
                        )
                    }
                    val version = data.resolve("test.sqlite").readBytes()
                    val failure = runCatching {
                        session.execute(
                            """
                            connection.exec('INSERT INTO items VALUES(2)')
                            await new Promise(resolve => setTimeout(resolve, 80))
                            """.trimIndent(),
                        )
                    }.exceptionOrNull()
                    assertTrue(failure?.message.orEmpty().contains("database is locked"))
                    session.execute("await require('node:fs/promises').writeFile('/work/result', 'ok')")
                    assertEquals("ok", work.resolve("result").readText())
                    assertTrue(version.contentEquals(data.resolve("test.sqlite").readBytes()))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 同一个授权目录的两个会话只能看到各自的活动 WAL，宿主主文件仍是可独立读取的已提交映像。
    @Test
    fun observeWalWithinItsSession() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "wal").toFile()
        val options = SessionOptions(fileAccess = FileAccess(dir, writable = true))
        val visible = "require('fs').existsSync('shared.db-wal')"
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { writer ->
                    val result = writer.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        globalThis.openDb = new DatabaseSync('shared.db')
                        openDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(n); INSERT INTO t VALUES(42)')
                        const fs = require('fs')
                        const data = fs.readFileSync('shared.db-wal')
                        const assert = require('node:assert/strict')
                        const size = data.length
                        const fd = fs.openSync('shared.db-wal', fs.constants.O_RDONLY)
                        assert.equal(fs.fstatSync(fd).size, size)
                        fs.closeSync(fd)
                        assert.throws(() => fs.openSync('shared.db-wal', 'w'), { code: 'EROFS' })
                        assert.throws(() => fs.readdirSync('shared.db-wal'), { code: 'ENOTDIR' })
                        assert.equal(fs.realpathSync('shared.db-wal'), '/shared.db-wal')
                        const stream = fs.createReadStream('shared.db-wal')
                        const chunks = []
                        for await (const chunk of stream) chunks.push(chunk)
                        data.length > 32 && Buffer.concat(chunks).equals(data)
                        """.trimIndent(),
                    )
                    assertEquals("true", result)
                    assertEquals("true", writer.execute(visible))
                    assertEquals(listOf("shared.db"), dir.list().orEmpty().toList())
                    runtime.openSession(options).use { reader ->
                        assertEquals("false", reader.execute(visible))
                        val value = reader.execute(
                            """
                            const { DatabaseSync } = require('node:sqlite')
                            const db = new DatabaseSync('shared.db', { readOnly: true })
                            const row = db.prepare('SELECT n FROM t').get()
                            db.close()
                            row.n
                            """.trimIndent(),
                        )
                        assertEquals("42", value)
                    }
                    assertEquals("false", writer.execute("openDb.close(); $visible"))
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    // 只在首次真正打开时编译 SQLite。仅导入、延迟连接和后续打开均不多读一份 WASM。
    @Test
    fun loadOnFirstOpen() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                val counts = session.execute(
                    """
                    const compile = WebAssembly.compile
                    let count = 0
                    WebAssembly.compile = (...args) => { count++; return compile(...args) }
                    const { DatabaseSync } = require('node:sqlite')
                    const first = new DatabaseSync(':memory:', { open: false })
                    const counts = [count]
                    first.open()
                    counts.push(count)
                    const second = new DatabaseSync(':memory:')
                    counts.push(count, second.prepare('SELECT 6 * 7 AS n').get().n)
                    first.close()
                    second.close()
                    counts
                    """.trimIndent(),
                )
                assertEquals("[0,1,1,42]", counts)
            }
        }
    }

    // 交付结果前写入文件，关闭后另一会话可只读打开。无授权不得读取磁盘或写入只读目录。
    @Test
    fun reopenAuthorizedDatabase() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                val create = """
                    const { DatabaseSync } = require('node:sqlite')
                    const db = new DatabaseSync('data.db')
                    db.exec('CREATE TABLE items(n INTEGER); INSERT INTO items VALUES(42)')
                    db.exec('BEGIN; UPDATE items SET n=100')
                    'saved'
                """.trimIndent()
                val writable = SessionOptions(fileAccess = FileAccess(dir, writable = true))
                runtime.openSession(writable).use { session ->
                    assertEquals("saved", session.execute(create))
                    assertEquals("SQLite format 3", dir.resolve("data.db").readBytes().decodeToString(0, 15))
                }
                val open = """
                    const { DatabaseSync } = require('node:sqlite')
                    const db = new DatabaseSync('data.db', { readOnly: true })
                    const row = db.prepare('SELECT n FROM items').get()
                    db.close()
                    row.n
                """.trimIndent()
                runtime.openSession(SessionOptions(fileAccess = FileAccess(dir))).use { session ->
                    assertEquals("42", session.execute(open))
                    assertTrue(runCatching { session.execute(create) }.isFailure)
                }
                runtime.openSession().use { session ->
                    assertTrue(runCatching { session.execute(open) }.isFailure)
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    // 外部更新优先，版本不匹配必须报告冲突，不能把旧快照覆盖到新文件。
    @Test
    fun detectExternalCommit() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "conflict").toFile()
        val options = SessionOptions(fileAccess = FileAccess(dir, writable = true))
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    session.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        globalThis.db = new DatabaseSync('conflict.sqlite')
                        db.exec('CREATE TABLE t(n INTEGER); INSERT INTO t VALUES(1)')
                        """.trimIndent(),
                    )
                    runtime.openSession(options).use { other ->
                        other.execute(
                            """
                            const { DatabaseSync } = require('node:sqlite')
                            const second = new DatabaseSync('conflict.sqlite')
                            second.exec('UPDATE t SET n=2')
                            second.close()
                            """.trimIndent(),
                        )
                    }
                    val file = dir.resolve("conflict.sqlite")
                    val latest = file.readBytes()
                    val failed = runCatching { session.execute("db.exec('UPDATE t SET n=3')") }.exceptionOrNull()
                    assertTrue(failed?.message.orEmpty().contains("database is locked"))
                    assertTrue(latest.contentEquals(file.readBytes()))
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
