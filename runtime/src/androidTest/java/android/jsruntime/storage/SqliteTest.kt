package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SqliteTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 两个挂载可使用同名文件和独立句柄，已提交数据可在新系统会话读取。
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
                        database.exec('CREATE TABLE items(name); INSERT INTO items VALUES(42)')
                        database.close()
                        fs.existsSync(file)
                        """.trimIndent(),
                    )
                    assertEquals("true", result)
                    assertEquals("home", File(home, "notes").readText())
                    assertEquals("state", File(state, "notes").readText())
                    assertTrue(db.length() >= 8192L)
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

    // 同一个挂载上的另一连接持有写锁时，原连接返回 SQLITE_BUSY，其他挂载仍可正常写入。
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
                            globalThis.writer = new DatabaseSync('/data/test.sqlite')
                            writer.exec('BEGIN IMMEDIATE; INSERT INTO items VALUES(1)')
                            """.trimIndent(),
                        )
                        val failure = session.execute(
                            "try { connection.exec('INSERT INTO items VALUES(2)') } catch (e) { return e.errcode }",
                        )
                        assertEquals("5", failure)
                        session.execute("await require('node:fs/promises').writeFile('/work/result', 'ok')")
                        assertEquals("ok", work.resolve("result").readText())
                        other.execute("writer.exec('COMMIT'); writer.close()")
                    }
                    session.execute("connection.exec('INSERT INTO items VALUES(2)')")
                    assertEquals("3", session.execute("connection.prepare('SELECT sum(id) n FROM items').get().n"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 两个会话和宿主文件系统应观察到同一份原生日志，最后一个连接关闭后删除 WAL。
    @Test
    fun observeSharedWal() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "wal").toFile()
        val options = SessionOptions(
            fileAccess = FileAccess(dir, writable = true),
            fileMount = "/data",
        )
        val visible = "require('fs').existsSync('/data/shared.db-wal')"
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { writer ->
                    val result = writer.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        globalThis.openDb = new DatabaseSync('/data/shared.db')
                        openDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(n); INSERT INTO t VALUES(42)')
                        const fs = require('fs')
                        const data = fs.readFileSync('/data/shared.db-wal')
                        const assert = require('node:assert/strict')
                        const size = data.length
                        const fd = fs.openSync('/data/shared.db-wal', fs.constants.O_RDONLY)
                        assert.equal(fs.fstatSync(fd).size, size)
                        fs.closeSync(fd)
                        assert.throws(() => fs.readdirSync('/data/shared.db-wal'), { code: 'ENOTDIR' })
                        assert.equal(fs.realpathSync('/data/shared.db-wal'), '/data/shared.db-wal')
                        const stream = fs.createReadStream('/data/shared.db-wal')
                        const chunks = []
                        for await (const chunk of stream) chunks.push(chunk)
                        data.length > 32 && Buffer.concat(chunks).equals(data)
                        """.trimIndent(),
                    )
                    assertEquals("true", result)
                    assertEquals("true", writer.execute(visible))
                    assertTrue(dir.resolve("shared.db-wal").length() > 32)
                    runtime.openSession(options).use { reader ->
                        assertEquals("true", reader.execute(visible))
                        val value = reader.execute(
                            """
                            const { DatabaseSync } = require('node:sqlite')
                            const db = new DatabaseSync('/data/shared.db', { readOnly: true })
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

    // 默认内存库及延迟打开均由宿主处理，不能触发 WASM 编译。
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
                assertEquals("[0,0,0,42]", counts)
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

    // 自动提交模式重用同一条预编译语句时应拿到其他会话刚提交的值。
    @Test
    fun detectExternalCommit() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "conflict").toFile()
        val options = SessionOptions(
            fileAccess = FileAccess(dir, writable = true),
            fileMount = "/data",
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    session.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        globalThis.db = new DatabaseSync('/data/conflict.sqlite')
                        db.exec('CREATE TABLE t(n INTEGER); INSERT INTO t VALUES(1)')
                        globalThis.readValue = db.prepare('SELECT n FROM t')
                        """.trimIndent(),
                    )
                    assertEquals("1", session.execute("readValue.get().n"))
                    runtime.openSession(options).use { other ->
                        other.execute(
                            """
                            const { DatabaseSync } = require('node:sqlite')
                            const second = new DatabaseSync('/data/conflict.sqlite')
                            second.exec('UPDATE t SET n=2')
                            second.close()
                            """.trimIndent(),
                        )
                    }
                    assertEquals("2", session.execute("readValue.get().n"))
                    session.execute("db.exec('UPDATE t SET n=n+1')")
                    assertEquals("3", session.execute("readValue.get().n"))
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
