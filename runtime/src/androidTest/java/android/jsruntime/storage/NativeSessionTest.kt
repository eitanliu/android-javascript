package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class NativeSessionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 保留内存文件的同步回调和独占锁时，挂载目录的原生 SQL 仍需等待宿主返回。
    @Test
    fun preserveFileCallbacksAlongsideNativeSqlite() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-callback").toFile()
        val options = SessionOptions(
            fileMounts = mapOf("/disk" to FileAccess(dir, writable = true)),
            preserveMemoryFileCalls = true,
            memoryFileLocks = true,
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val value = session.execute(
                        """
                        const fs = require('node:fs')
                        const { DatabaseSync } = require('node:sqlite')
                        fs.writeFileSync('/input', '42')
                        const fd = fs.openSync('/input', 'r')
                        await host.tryLockExclusive(fd)
                        const db = new DatabaseSync('/disk/test.sqlite')
                        const [text] = ['/input'].map(path => fs.readFileSync(path, 'utf8'))
                        const row = db.prepare('SELECT ? AS value').get(text)
                        db.close()
                        fs.closeSync(fd)
                        row.value
                        """.trimIndent(),
                    )
                    assertEquals("42", value)
                    assertTrue(dir.resolve("test.sqlite").isFile)
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    // 相对路径按每次打开时的工作目录解析。切换目录后保留同一个子类实例和不同库的数据。
    @Test
    fun resolveOnEachOpen() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-relative").toFile()
        val first = root.resolve("one").apply { mkdir() }
        val second = root.resolve("two").apply { mkdir() }
        val options = SessionOptions(
            fileMounts = mapOf(
                "/one" to FileAccess(first, writable = true),
                "/two" to FileAccess(second, writable = true),
            ),
            synchronousDatabases = setOf("/two/data.db"),
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        const assert = require('node:assert/strict')
                        class Custom extends DatabaseSync {
                          #started = this.isOpen
                          started() { return this.#started }
                        }
                        assert.throws(() => new DatabaseSync('/one'), { code: 'ERR_SQLITE_ERROR', errcode: 14 })
                        assert.throws(() => new DatabaseSync('/two'), { code: 'ERR_SQLITE_ERROR', errcode: 14 })
                        process.chdir('/two')
                        const db = new Custom('data.db', { open: false })
                        assert.equal(db.started(), false)
                        process.chdir('/one')
                        db.open()
                        assert.equal(db.location(), '/one/data.db')
                        db.exec('CREATE TABLE t(n); INSERT INTO t VALUES(12)')
                        db.close()
                        process.chdir('/two')
                        db.open()
                        assert.equal(db.location(), '/two/data.db')
                        db.exec('CREATE TABLE t(n); INSERT INTO t VALUES(30)')
                        const peer = new Custom('data.db', { readOnly: true })
                        assert.ok(peer instanceof Custom && peer.started())
                        const value = peer.prepare('SELECT n FROM t').get().n
                        peer.close()
                        db.close()
                        process.chdir('/one')
                        db.open()
                        const total = value + db.prepare('SELECT n FROM t').get().n
                        db.close()
                        total
                        """.trimIndent(),
                    )
                    assertEquals("42", result)
                    assertTrue(first.resolve("data.db").length() > 0)
                    assertTrue(second.resolve("data.db").length() > 0)
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 保持两个独立 isolate 和数据库连接同时打开，读者事务持有旧快照，写锁和提交直接作用于宿主文件。
    @Test
    fun coordinateTwoSystemSessions() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-live").toFile()
        try {
            val options = SessionOptions(fileAccess = FileAccess(dir, writable = true), timeoutMillis = 15000)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { writer ->
                    runtime.openSession(options.copy(fileAccess = FileAccess(dir, writable = true))).use { reader ->
                        val open = """
                            const { DatabaseSync } = require('node:sqlite')
                            globalThis.db = new DatabaseSync('live.sqlite')
                        """.trimIndent()
                        writer.execute(open + "\ndb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(n); INSERT INTO t VALUES(7)')")
                        assertTrue(dir.resolve("live.sqlite-wal").length() > 0)
                        assertTrue(dir.resolve("live.sqlite-shm").isFile)
                        reader.execute(open + "\ndb.exec('BEGIN')")
                        val select = "db.prepare('SELECT n FROM t').get().n"
                        assertEquals("7", reader.execute(select))
                        writer.execute("db.exec('BEGIN IMMEDIATE; UPDATE t SET n=42')")
                        assertEquals("5", reader.execute("try { db.exec('UPDATE t SET n=99') } catch (e) { return e.errcode }"))
                        writer.execute("db.exec('COMMIT')")
                        assertEquals("7", reader.execute(select))
                        reader.execute("db.exec('COMMIT')")
                        assertEquals("42", reader.execute(select))
                        reader.execute("db.close()")
                        writer.execute("db.close()")
                        assertTrue(!dir.resolve("live.sqlite-wal").exists())
                    }
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    // 关闭正在等待 JS 自定义函数的会话，原生调用应被唤醒、回滚并释放写锁。
    @Test
    fun cancelCallbackAndRollback() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-callback").toFile()
        try {
            val entered = CompletableDeferred<Unit>()
            val access = FileAccess(dir, writable = true)
            val options = SessionOptions(fileAccess = access, functions = mapOf("entered" to {
                entered.complete(Unit)
                JsonNull
            }))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { writer ->
                    val task = async(Dispatchers.Default) {
                        runCatching {
                            writer.execute(
                                """
                                const { DatabaseSync } = require('node:sqlite')
                                const db = new DatabaseSync('abort.sqlite')
                                db.exec('CREATE TABLE t(n); INSERT INTO t VALUES(7); BEGIN IMMEDIATE; UPDATE t SET n=9')
                                db.function('pause', () => {
                                  host.entered()
                                  const until = Date.now() + 30000
                                  while (Date.now() < until) {}
                                  return 1
                                })
                                db.prepare('SELECT pause()').get()
                                db.exec('COMMIT')
                                """.trimIndent(),
                            )
                        }
                    }
                    withTimeout(10000) { entered.await() }
                    writer.close()
                    assertTrue(withTimeout(5000) { task.await() }.isFailure)
                }
                runtime.openSession(SessionOptions(fileAccess = access, timeoutMillis = 10000)).use { reader ->
                    val value = reader.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        const db = new DatabaseSync('abort.sqlite', { timeout: 3000 })
                        db.exec('BEGIN IMMEDIATE')
                        const n = db.prepare('SELECT n FROM t').get().n
                        db.exec('COMMIT')
                        db.close()
                        n
                        """.trimIndent(),
                    )
                    assertEquals("7", value)
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    // 只读目录和未授权会话不能新建数据库。授权回调只可进一步限制连接，不得放行外部文件。
    @Test
    fun protectFileAccess() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-access").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                for (access in listOf(null, FileAccess(dir))) {
                    runtime.openSession(SessionOptions(fileAccess = access)).use { session ->
                        val answer = session.execute(
                            """
                            const { DatabaseSync } = require('node:sqlite')
                            try { new DatabaseSync('missing.sqlite') } catch (e) { return e.errcode }
                            """.trimIndent(),
                        )
                        assertEquals("14", answer)
                    }
                }
                assertTrue(dir.list().orEmpty().isEmpty())
                val options = SessionOptions(fileAccess = FileAccess(dir, writable = true))
                runtime.openSession(options).use { session ->
                    val answer = session.execute(
                        """
                        const { DatabaseSync } = require('node:sqlite')
                        const db = new DatabaseSync('example.sqlite')
                        db.setAuthorizer(() => 0)
                        const errors = []
                        for (const sql of ["ATTACH 'outside.sqlite' AS other", "VACUUM INTO 'outside.db'"]) {
                          try { db.exec(sql) } catch (error) { errors.push(error.errcode) }
                        }
                        db.close()
                        errors
                        """.trimIndent(),
                    )
                    assertEquals("[23,23]", answer)
                }
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
