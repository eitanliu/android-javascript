package com.eitanliu.javascript

import android.jsruntime.platform.NativeSqlite
import android.jsruntime.platform.SqliteFailure
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** 会话内串行执行 SQL，连接和语句只使用局部编号。取消会话时中断当前操作并释放资源。 */
class SessionSqlite(private val access: FileAccess?, private val memory: Boolean) : AutoCloseable {
    private class Connection(val db: NativeSqlite, val path: String) {
        val statements = mutableMapOf<Int, NativeSqlite.Statement>()
        var backup: NativeSqlite.Backup? = null
    }

    private val lock = Mutex()
    private val connections = mutableMapOf<Int, Connection>()
    private var next = 0
    @Volatile private var closed = false
    @Volatile private var running: NativeSqlite? = null

    suspend fun perform(args: JsonArray): JsonObject = withContext(Dispatchers.IO) {
        try {
            lock.withLock {
                check(!closed)
                try {
                    execute(args)
                } catch (error: SqliteFailure) {
                    buildJsonObject {
                        put("error", error.message)
                        put("errcode", error.number)
                        put("errstr", error.description)
                    }
                } catch (error: IllegalArgumentException) {
                    buildJsonObject {
                        put("error", error.message)
                        put("code", "ERR_INVALID_ARG_VALUE")
                    }
                } finally {
                    running = null
                }
            }
        } finally {
            if (closed) release()
        }
    }

    private suspend fun execute(args: JsonArray): JsonObject {
        val action = args[0].jsonPrimitive.content
        if (action == "open") {
            val path = args[1].jsonPrimitive.content
            val config = args[2].jsonObject
            val db = try {
                when {
                    path == ":memory:" || path.isEmpty() -> NativeSqlite(null, config)
                    memory -> {
                        val peer = connections.values.firstOrNull { it.path == path }
                        val initial = if (peer == null) Base64.decode(args[4].jsonPrimitive.content, Base64.DEFAULT) else null
                        NativeSqlite(null, config, initial, peer?.db)
                    }
                    else -> checkNotNull(access).sqliteDatabase(path, config)
                }
            } catch (_: Exception) {
                throw SqliteFailure(14, "unable to open database file", "unable to open database file")
            }
            running = db
            val key = ++next
            connections[key] = Connection(db, path)
            return buildJsonObject {
                put("id", key)
                put("limits", buildJsonArray {
                    for (i in 0..10) {
                        val value = args[3].jsonArray[i].jsonPrimitive
                        if (value != JsonNull) db.limit(i, value.int)
                        add(JsonPrimitive(db.limit(i)))
                    }
                })
            }
        }
        val id = args[1].jsonPrimitive.int
        val connection = checkNotNull(connections[id]) { "database is not open" }
        val db = connection.db
        running = db
        val statements = connection.statements
        if (action == "backupStart") {
            check(connection.backup == null)
            val source = connections.getValue(args[2].jsonPrimitive.int).db
            connection.backup = db.Backup(source, args[3].jsonPrimitive.content, args[4].jsonPrimitive.content)
            return JsonObject(emptyMap())
        }
        if (action == "backupStep") {
            val progress = checkNotNull(connection.backup).copy(args[2].jsonPrimitive.int)
            return buildJsonObject { put("value", progress) }
        }
        if (action == "backupEnd") {
            connection.backup?.close()
            connection.backup = null
        }
        val value = when (action) {
            "backupEnd" -> JsonNull
            "close" -> {
                db.close()
                connections.remove(id)
                return JsonObject(emptyMap())
            }
            "exec" -> {
                db.exec(args[2].jsonPrimitive.content)
                JsonNull
            }
            "prepare" -> {
                val statement = db.Statement(args[2].jsonPrimitive.content)
                val key = ++next
                statements[key] = statement
                JsonObject(statement.metadata() + ("id" to JsonPrimitive(key)))
            }
            "finalize" -> {
                statements.remove(args[2].jsonPrimitive.int)?.close()
                JsonNull
            }
            "query" -> {
                val statement = checkNotNull(statements[args[2].jsonPrimitive.int]) { "statement has been finalized" }
                val mode = args[3].jsonPrimitive.content
                statement.bind(args[4].jsonArray)
                val rows = try {
                    buildJsonArray {
                        while (statement.step()) {
                            if (mode != "run") add(statement.row())
                            if (mode != "all") break
                        }
                    }
                } finally {
                    statement.reset()
                }
                buildJsonObject {
                    put("rows", rows)
                    put("expanded", statement.expanded)
                    put("changes", db.changes.toString())
                    put("lastInsertRowid", db.lastInsertRowid.toString())
                }
            }
            "defensive" -> {
                db.defensive(args[2] == JsonPrimitive(true))
                JsonNull
            }
            "limit" -> JsonPrimitive(db.limit(args[2].jsonPrimitive.int, args[3].jsonPrimitive.int))
            "serialize" -> JsonPrimitive(Base64.encodeToString(db.serialize(args[2].jsonPrimitive.content), Base64.NO_WRAP))
            "deserialize" -> {
                db.deserialize(args[2].jsonPrimitive.content, Base64.decode(args[3].jsonPrimitive.content, Base64.DEFAULT))
                JsonNull
            }
            else -> error("Unknown SQLite operation")
        }
        return buildJsonObject {
            put("value", value)
            put("transaction", db.transaction)
            db.changedImage()?.let { put("image", Base64.encodeToString(it, Base64.NO_WRAP)) }
        }
    }

    private fun release() {
        if (!lock.tryLock()) return
        try {
            for (connection in connections.values) connection.db.close()
            connections.clear()
        } finally {
            lock.unlock()
        }
    }

    override fun close() {
        closed = true
        running?.interrupt()
        release()
    }
}
