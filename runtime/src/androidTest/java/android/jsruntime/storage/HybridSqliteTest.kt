package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class HybridSqliteTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 同名文件位于两个独立挂载。原生连接与打开失败均不加载 WASM，仅显式同步路径按需编译一次。
    @Test
    fun chooseEnginePerMountedFile() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-engines").toFile()
        val native = root.resolve("one").apply { mkdir() }
        val sync = root.resolve("two").apply { mkdir() }
        val options = SessionOptions(
            fileAccess = FileAccess(native, writable = true),
            fileMount = "/native",
            fileMounts = mapOf("/sync" to FileAccess(sync, writable = true)),
            synchronousDatabases = setOf("/sync/data.db"),
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const compile = WebAssembly.compile
                        let count = 0
                        WebAssembly.compile = (...args) => { count++; return compile(...args) }
                        const { DatabaseSync, StatementSync } = require('node:sqlite')
                        const assert = require('node:assert/strict')
                        assert.throws(() => new DatabaseSync('/sync/missing.db', {readOnly:true}), {errcode:14})
                        const delayed = new DatabaseSync('/sync/data.db', {open:false})
                        const db = new DatabaseSync('/native/data.db')
                        db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(n); INSERT INTO t VALUES(12)')
                        const counts = [count]
                        delayed.open()
                        delayed.exec('CREATE TABLE t(n); INSERT INTO t VALUES(30)')
                        const query = delayed.prepare('SELECT n FROM t')
                        assert.ok(delayed instanceof DatabaseSync && query instanceof StatementSync)
                        const read = Function('Open', `
                          const view = new Open('/sync/data.db', {readOnly:true})
                          try { return view.prepare('SELECT n FROM t').get().n }
                          finally { view.close() }
                        `)
                        assert.equal(read(DatabaseSync), 30)
                        assert.equal(db.prepare('SELECT n FROM t').get().n, 12)
                        counts.push(count)
                        globalThis.live = db
                        delayed.close()
                        counts
                        """.trimIndent(),
                    )
                    assertEquals("[0,1]", result)
                    assertTrue(native.resolve("data.db-wal").length() > 32)
                    assertTrue(sync.resolve("data.db").length() > 0)
                    assertTrue(!sync.resolve("missing.db").exists())
                    assertEquals("false", session.execute("live.close(); live.isOpen"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 以真实 WAL 主库为源，跨引擎备份后从新会话读取两份副本，并核对分步进度与文件授权。
    @Test
    fun backupAcrossEngines() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "sqlite-copy").toFile()
        val options = SessionOptions(
            fileMounts = mapOf("/data" to FileAccess(directory, writable = true)),
            synchronousDatabases = setOf("/data/copy.db"),
        )
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { DatabaseSync, backup } = require('node:sqlite')
                        const assert = require('node:assert/strict')
                        const source = new DatabaseSync('/data/source.db')
                        source.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(n); INSERT INTO items VALUES(42)')
                        source.exec('BEGIN IMMEDIATE; INSERT INTO items VALUES(99)')
                        await assert.rejects(backup(source, '/data/copy.db'), {code:'ERR_SQLITE_ERROR'})
                        source.exec('ROLLBACK; BEGIN; SELECT * FROM items')
                        const progress = []
                        const pages = await backup(source, '/data/./copy.db', {rate:1, progress: step => progress.push(step)})
                        assert.ok(pages >= 2)
                        assert.equal(progress.length, pages - 1)
                        source.exec('COMMIT')
                        source.close()
                        const copy = new DatabaseSync('/data/copy.db')
                        assert.equal(copy.constructor, DatabaseSync)
                        copy.exec('INSERT INTO items VALUES(7)')
                        copy.exec('BEGIN; UPDATE items SET n=900')
                        await assert.rejects(backup(copy, '/data/uncommitted.db'), {code:'ERR_SQLITE_ERROR'})
                        copy.exec('ROLLBACK')
                        await backup(copy, '/data/restore.db')
                        copy.close()
                        'ok'
                        """.trimIndent(),
                    )
                    assertEquals("ok", result)
                }
                val readOnly = options.copy(fileMounts = mapOf("/data" to FileAccess(directory)))
                runtime.openSession(readOnly).use { session ->
                    val totals = session.execute(
                        """
                        const { DatabaseSync, backup } = require('node:sqlite')
                        const assert = require('node:assert/strict')
                        const values = []
                        for (const name of ['source', 'copy', 'restore']) {
                          const db = new DatabaseSync('/data/' + name + '.db', {readOnly:true})
                          values.push(db.prepare('SELECT sum(n) n FROM items').get().n)
                          if (name === 'copy') await assert.rejects(backup(db, '/data/denied.db'), {errcode:14})
                          db.close()
                        }
                        values
                        """.trimIndent(),
                    )
                    assertEquals("[42,49,49]", totals)
                    assertTrue(!directory.resolve("denied.db").exists())
                    assertTrue(!directory.resolve("uncommitted.db").exists())
                }
            }
        } finally {
            directory.deleteRecursively()
        }
    }
}
