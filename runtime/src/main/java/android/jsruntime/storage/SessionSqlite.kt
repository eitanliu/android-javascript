package android.jsruntime.storage

import android.jsruntime.platform.NativeSqlite
import android.jsruntime.platform.SqliteFailure
import android.util.Base64
import kotlinx.coroutines.CancellationException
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
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.concurrent.CompletableFuture

/** 会话内串行执行 SQL，连接和语句只使用局部编号。取消会话时中断当前操作并释放资源。 */
class SessionSqlite(
    private val openFile: suspend (String, JsonObject) -> NativeSqlite?,
    private val memory: Boolean,
    private val publish: (JsonObject) -> Unit,
) : AutoCloseable {
    private class Connection(val db: NativeSqlite, val path: String) {
        val statements = mutableMapOf<Int, NativeSqlite.Statement>()
        val sessions = mutableMapOf<Int, NativeSqlite.Session>()
        var backup: NativeSqlite.Backup? = null
    }

    private val lock = Mutex()
    private val connections = mutableMapOf<Int, Connection>()
    private var next = 0
    @Volatile
    private var closed = false
    @Volatile
    private var running: NativeSqlite? = null
    private class Pending(val id: Int, val value: CompletableFuture<ByteArray?>)
    @Volatile
    private var waiting: Pending? = null
    private var requestId = 0L

    // 已在 IO 调度器的连接锁内。只挂起当前 SQLite 调用线程，不占用宿主端口调度器。
    private fun invoke(id: Int, phase: Int, group: Int, values: Array<ByteArray>): ByteArray? {
        val pending = Pending(++next, CompletableFuture())
        waiting = pending
        try {
            if (closed) return null
            publish(buildJsonObject {
                put("sqliteCallback", pending.id)
                put("request", requestId)
                put("handler", id)
                put("phase", phase)
                put("group", group)
                put("args", buildJsonArray {
                    for (value in values) add(JsonPrimitive(Base64.encodeToString(value, Base64.NO_WRAP)))
                })
            })
            return pending.value.get()
        } finally {
            waiting = null
        }
    }

    fun answer(args: JsonArray) {
        val pending = waiting ?: return
        if (pending.id != args[0].jsonPrimitive.int) return
        try {
            val bytes = args[1].jsonPrimitive.contentOrNull?.let { Base64.decode(it, Base64.DEFAULT) }
            pending.value.complete(bytes)
        } catch (error: Exception) {
            pending.value.complete(null)
            throw error
        }
    }

    suspend fun perform(id: Long, args: JsonArray): JsonObject = withContext(Dispatchers.IO) {
        try {
            lock.withLock {
                check(!closed)
                try {
                    requestId = id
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
                if (path == ":memory:" || path.isEmpty()) NativeSqlite(null, config)
                else openFile(path, config) ?: run {
                    check(memory)
                    val peer = connections.values.firstOrNull { it.path == path }
                    val initial = if (peer == null) {
                        val image = requireNotNull(args[4].jsonPrimitive.contentOrNull)
                        Base64.decode(image, Base64.DEFAULT)
                    } else null
                    NativeSqlite(null, config, initial, peer?.db)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                throw SqliteFailure(14, "unable to open database file", "unable to open database file")
            }
            running = db
            db.callback = ::invoke
            try {
                val limits = configureLimits(db, args[3].jsonArray)
                val key = ++next
                connections[key] = Connection(db, path)
                return buildJsonObject {
                    put("id", key)
                    put("limits", limits)
                }
            } catch (error: Throwable) {
                db.close()
                throw error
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
            "define" -> {
                db.define(
                    args[2].jsonPrimitive.int, args[3].jsonPrimitive.content, args[4].jsonPrimitive.int,
                    args[5].jsonPrimitive.int, args[6].jsonPrimitive.int,
                )
                JsonNull
            }
            "session" -> {
                val session = db.Session(args[2].jsonPrimitive.content, args[3].jsonPrimitive.contentOrNull)
                val key = ++next
                connection.sessions[key] = session
                JsonPrimitive(key)
            }
            "changes" -> {
                val session = connection.sessions.getValue(args[2].jsonPrimitive.int)
                JsonPrimitive(Base64.encodeToString(session.changes(args[3] == JsonPrimitive(true)), Base64.NO_WRAP))
            }
            "sessionClose" -> {
                connection.sessions.remove(args[2].jsonPrimitive.int)?.close()
                JsonNull
            }
            "apply" -> JsonPrimitive(db.applyChangeset(
                Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT),
                args[3].jsonPrimitive.int, args[4] == JsonPrimitive(true),
            ))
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
                    // 授权回调或表结构变化可能使 SQLite 在 step 时重新编译，列信息以执行后的语句为准。
                    if (statement.wasReprepared()) put("columns", statement.metadata().getValue("columns"))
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
            db.changedImage()?.let { image ->
                put("image", Base64.encodeToString(image, Base64.NO_WRAP))
                db.volumeWal()?.let { put("wal", Base64.encodeToString(it, Base64.NO_WRAP)) }
            }
        }
    }

    // sqlite3_limit 返回修改前的值。先取得当前构建的上下界，再恢复默认值或应用用户配置。
    private fun configureLimits(db: NativeSqlite, settings: JsonArray) = buildJsonArray {
        for (i in 0..10) {
            val value = settings[i].jsonPrimitive
            val original = db.limit(i, Int.MAX_VALUE)
            val maximum = db.limit(i, 0)
            val minimum = db.limit(i, if (value == JsonNull) original else value.int)
            add(buildJsonArray {
                add(JsonPrimitive(minimum))
                add(JsonPrimitive(maximum))
                add(JsonPrimitive(db.limit(i)))
            })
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
        waiting?.value?.complete(null)
        running?.interrupt()
        release()
    }
}
