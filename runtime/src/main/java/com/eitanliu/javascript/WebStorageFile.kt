package com.eitanliu.javascript

import android.database.DatabaseErrorHandler
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File

/**
 * 宿主单独指定的 Web Storage 文件。键和值是小端 UTF-16 码元的 BLOB，可原样传递 NUL 与孤立代理码元。
 * 每次求值前读取已提交值，求值交付前只提交本次变更。文件和 SQLite 日志均由系统管理，不向脚本提供目录或 SQL。
 * 不使用系统默认的损坏删库恢复。文件损坏、格式不兼容或事务失败时保留原文件，向会话报告错误。
 */
class WebStorageFile(private val file: File) {
    class Failure(message: String, cause: Exception? = null) : Exception(message, cause)

    suspend fun perform(
        args: JsonArray,
        buffers: List<ByteArray>,
        deliver: (ByteArray) -> Unit,
    ): JsonElement = withContext(Dispatchers.IO) {
        val method = args.first().jsonPrimitive.content
        val reading = method == "load"
        if (reading && !file.exists()) return@withContext buildJsonObject {}
        val flags = SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.NO_LOCALIZED_COLLATORS
        val preserve = DatabaseErrorHandler { throw Failure("Invalid localStorage file") }
        try {
            SQLiteDatabase.openDatabase(file.absolutePath, null, flags, preserve).use { database ->
                val table = DatabaseUtils.longForQuery(
                    database,
                    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='nodejs_webstorage_state'",
                    null,
                )
                if (table == 0L) {
                    val other = DatabaseUtils.longForQuery(
                        database,
                        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'android_metadata'",
                        null,
                    )
                    if (other != 0L) throw Failure("Invalid localStorage file")
                    database.execSQL("PRAGMA encoding = 'UTF-16le'")
                }
                database.beginTransaction()
                try {
                    if (table == 0L) createTables(database)
                    val version = DatabaseUtils.longForQuery(database, "SELECT schema_version FROM nodejs_webstorage_state", null)
                    if (version > 1) throw Failure("localStorage was created with a newer version of Node.js")
                    if (version != 1L) throw Failure("Unsupported localStorage version")
                    val result = when (method) {
                        "load" -> {
                            val bytes = snapshot(database)
                            if (bytes.isNotEmpty()) deliver(bytes)
                            buildJsonObject {}
                        }
                        "commit" -> {
                            if (args[1].jsonPrimitive.boolean) database.execSQL("DELETE FROM nodejs_webstorage")
                            if (buffers.isNotEmpty()) apply(database, buffers.single())
                            JsonNull
                        }
                        else -> throw Failure("Unknown localStorage operation")
                    }
                    currentCoroutineContext().ensureActive()
                    database.setTransactionSuccessful()
                    result
                } finally {
                    database.endTransaction()
                }
            }
        } catch (error: SQLiteException) {
            val message = if (error.message?.contains("QuotaExceeded") == true) {
                "Setting the value exceeded the quota"
            } else {
                "Cannot ${if (reading) "read" else "update"} localStorage"
            }
            throw Failure(message, error)
        }
    }

    // 与 Node 的版本 1 格式共用两张表和三个配额触发器。BLOB 的 length 即字节数，兼容没有 octet_length 的系统。
    private fun createTables(database: SQLiteDatabase) {
        val version = DatabaseUtils.stringForQuery(database, "SELECT sqlite_version()", null).split('.')
        val strict = if (version[0].toInt() > 3 || version[1].toInt() >= 37) " STRICT" else ""
        database.execSQL(
            "CREATE TABLE IF NOT EXISTS nodejs_webstorage (key BLOB NOT NULL PRIMARY KEY, value BLOB NOT NULL)$strict",
        )
        database.execSQL(
            """
            CREATE TABLE IF NOT EXISTS nodejs_webstorage_state (
                max_size INTEGER NOT NULL DEFAULT 10485760, total_size INTEGER NOT NULL,
                schema_version INTEGER NOT NULL DEFAULT 0, single_row_ INTEGER NOT NULL DEFAULT 1 PRIMARY KEY CHECK(single_row_=1)
            )$strict
            """.trimIndent(),
        )
        database.execSQL("INSERT OR IGNORE INTO nodejs_webstorage_state (total_size, schema_version) VALUES (0, 1)")
        val added = "length(NEW.key) + length(NEW.value)"
        val removed = "length(OLD.key) + length(OLD.value)"
        val changes = mapOf("insert" to added, "update" to "($added) - ($removed)", "delete" to "-($removed)")
        for ((operation, change) in changes) {
            database.execSQL(
                """
                CREATE TRIGGER IF NOT EXISTS nodejs_quota_$operation AFTER $operation ON nodejs_webstorage BEGIN
                    UPDATE nodejs_webstorage_state SET total_size = total_size + $change;
                    SELECT RAISE(ABORT, 'QuotaExceeded') WHERE EXISTS (
                        SELECT 1 FROM nodejs_webstorage_state WHERE total_size > max_size
                    );
                END
                """.trimIndent(),
            )
        }
    }

    private fun snapshot(database: SQLiteDatabase): ByteArray {
        val bytes = ByteArrayOutputStream()
        val result = DataOutputStream(bytes)
        val sql = """
            SELECT rowid, length(key), length(value),
                   CASE WHEN length(key) <= 65536 THEN key END,
                   CASE WHEN length(value) <= 65536 THEN value END
            FROM nodejs_webstorage ORDER BY key
        """.trimIndent()
        database.rawQuery(sql, null).use { rows ->
            while (rows.moveToNext()) {
                val row = rows.getLong(0)
                val key = rows.getInt(1)
                val value = rows.getInt(2)
                if (key % 2 != 0 || value % 2 != 0) throw Failure("Invalid localStorage encoding")
                result.writeInt(key)
                result.writeInt(value)
                if (rows.isNull(3)) readBlob(database, result, row, "key", key) else result.write(rows.getBlob(3))
                if (rows.isNull(4)) readBlob(database, result, row, "value", value) else result.write(rows.getBlob(4))
            }
        }
        return bytes.toByteArray()
    }

    // 分片适配不同系统的 CursorWindow，每条记录的总长度由数据库和 Web Storage 配额决定。
    private fun readBlob(database: SQLiteDatabase, result: DataOutputStream, row: Long, column: String, size: Int) {
        var offset = 0
        val sql = "SELECT substr($column, ?, 65536) FROM nodejs_webstorage WHERE rowid=?"
        while (offset < size) {
            val args = arrayOf((offset + 1).toString(), row.toString())
            database.rawQuery(sql, args).use { cursor ->
                check(cursor.moveToFirst())
                val part = cursor.getBlob(0)
                check(part.isNotEmpty())
                result.write(part)
                offset += part.size
            }
        }
    }

    // 长度是大端有符号整数，值长 -1 表示删除。先 UPDATE 再 INSERT，保证覆盖只计算差额。
    private fun apply(database: SQLiteDatabase, bytes: ByteArray) {
        val input = DataInputStream(ByteArrayInputStream(bytes))
        while (input.available() > 0) {
            val keySize = input.readInt()
            val valueSize = input.readInt()
            require(keySize >= 0 && keySize % 2 == 0 && (valueSize == -1 || valueSize >= 0 && valueSize % 2 == 0))
            require(keySize.toLong() + maxOf(0, valueSize) <= input.available())
            val key = ByteArray(keySize).also(input::readFully)
            if (valueSize == -1) {
                database.execSQL("DELETE FROM nodejs_webstorage WHERE key=?", arrayOf(key))
            } else {
                val value = ByteArray(valueSize).also(input::readFully)
                val updated = database.compileStatement("UPDATE nodejs_webstorage SET value=? WHERE key=?").use {
                    it.bindBlob(1, value)
                    it.bindBlob(2, key)
                    it.executeUpdateDelete()
                }
                if (updated == 0) {
                    database.execSQL("INSERT INTO nodejs_webstorage (key,value) VALUES (?,?)", arrayOf(key, value))
                }
            }
        }
    }
}
