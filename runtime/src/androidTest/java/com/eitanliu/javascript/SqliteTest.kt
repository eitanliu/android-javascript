package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class SqliteTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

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
