package android.jsruntime.storage

import android.jsruntime.platform.NativeSqlite
import android.jsruntime.platform.SqliteFailure
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class NativeSqliteTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val defaults = JsonObject(emptyMap())

    // JNI 传递标准 UTF-8、空字节、64 位整数和二进制视图，列元数据及序列化结果来自 SQLite。
    @Test
    fun roundTripBindings() {
        NativeSqlite(null, defaults).use { db ->
            db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, title TEXT, data BLOB)")
            db.Statement("INSERT INTO t VALUES(?, :title, ?)").use { statement ->
                val input = """[[1,1,"9223372036854775807"],[2,3,"中文\u0000🙂"],[3,4,"AP8="]]"""
                statement.bind(Json.parseToJsonElement(input).jsonArray)
                assertEquals(false, statement.step())
                assertEquals(1L, db.changes)
                assertEquals(Long.MAX_VALUE, db.lastInsertRowid)
            }
            db.Statement("SELECT * FROM t").use { statement ->
                assertTrue(statement.step())
                val row = statement.row()
                assertEquals(Long.MAX_VALUE.toString(), row[0].jsonArray[1].jsonPrimitive.content)
                assertEquals("中文\u0000🙂", row[1].jsonArray[1].jsonPrimitive.content)
                assertEquals("AP8=", row[2].jsonArray[1].jsonPrimitive.content)
            }
            assertEquals("SQLite format 3", db.serialize("main").decodeToString(0, 15))
        }
    }

    // 两个真实连接直接共享 WAL，写者冲突时返回 SQLITE_BUSY，拒绝绕过目录授权附加外部数据库。
    @Test
    fun observeRealWalAndLocks() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "native-sqlite").toFile()
        try {
            val files = FileAccess(dir, writable = true)
            files.sqliteDatabase("storage.sqlite", defaults).use { db ->
                db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(n INTEGER); INSERT INTO t VALUES(7)")
                assertTrue(dir.resolve("storage.sqlite-wal").length() > 0)
                assertTrue(dir.resolve("storage.sqlite-shm").isFile)
                files.sqliteDatabase("storage.sqlite", defaults).use { other ->
                    db.exec("BEGIN IMMEDIATE; UPDATE t SET n=42")
                    assertTrue(db.transaction)
                    val error = runCatching { other.exec("UPDATE t SET n=99") }.exceptionOrNull()
                    assertEquals(5, (error as? SqliteFailure)?.number)
                    db.exec("COMMIT")
                    other.Statement("SELECT n FROM t").use { statement ->
                        assertTrue(statement.step())
                        assertEquals("42", statement.row()[0].jsonArray[1].jsonPrimitive.content)
                    }
                }
                for (sql in listOf("ATTACH 'outside.db' AS extra", "VACUUM INTO 'outside.db'")) {
                    val error = runCatching { db.exec(sql) }.exceptionOrNull()
                    assertEquals(23, (error as? SqliteFailure)?.number)
                }
            }
            assertTrue(dir.resolve("storage.sqlite").length() > 0)
            assertTrue(!dir.resolve("storage.sqlite-wal").exists())
        } finally {
            dir.deleteRecursively()
        }
    }
}
