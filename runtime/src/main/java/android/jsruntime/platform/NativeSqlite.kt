package android.jsruntime.platform

import android.os.ParcelFileDescriptor
import android.util.Base64
import androidx.annotation.Keep
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.IOException

class SqliteFailure(val number: Int, val description: String, message: String) : IOException(message)

/**
 * 一个会话独占连接及其语句。文件描述符仅在打开时借用，空描述符对应 SQLite 内存数据库。
 * 同一连接由宿主排队执行，interrupt 可从取消线程调用。数据库关闭后所有语句失效。
 */
@Keep
class NativeSqlite(
    file: ParcelFileDescriptor?,
    options: JsonObject,
    initialImage: ByteArray? = null,
    sharedVolume: NativeSqlite? = null,
) : AutoCloseable {
    companion object {
        init {
            System.loadLibrary("android_jsruntime_platform")
        }
    }

    private external fun nativeVolume(volume: Long, action: Int, image: ByteArray?): Long
    private external fun nativeWal(volume: Long): ByteArray?
    private external fun nativeOpen(fd: Int, flags: Int, timeout: Int, volume: Long): Long
    private external fun nativeExec(db: Long, sql: ByteArray): Int
    private external fun nativePrepare(db: Long, sql: ByteArray): Long
    private external fun nativeDbValue(db: Long, op: Int, arg: Int, value: Int): Long
    private external fun nativeError(db: Long, code: Int): ByteArray
    private external fun nativeValue(statement: Long, op: Int, index: Int): Long
    private external fun nativeBytes(statement: Long, op: Int, index: Int): ByteArray?
    private external fun nativeBind(statement: Long, index: Int, type: Int, number: Long, data: ByteArray?): Int
    private external fun nativeSerialize(db: Long, schema: ByteArray): ByteArray?
    private external fun nativeDeserialize(db: Long, schema: ByteArray, data: ByteArray, readOnly: Boolean): Int
    private external fun nativeBackupStart(source: Long, target: Long, from: ByteArray, to: ByteArray): Long
    private external fun nativeBackup(job: Long, action: Int, rate: Int): Int
    private external fun nativeFunction(db: Long, id: Int, name: ByteArray, arity: Int, flags: Int, kind: Int): Int
    private external fun nativeSession(db: Long, schema: ByteArray, table: ByteArray?): Long
    private external fun nativeChanges(session: Long, action: Int): ByteArray?
    private external fun nativeApply(db: Long, data: ByteArray, id: Int, filter: Boolean): Int

    private var database: Long
    private var volume: Long
    private val statements = mutableSetOf<Statement>()
    private val backups = mutableSetOf<Backup>()
    private val sessions = mutableSetOf<Session>()
    var callback: ((Int, Int, Int, Array<ByteArray>) -> ByteArray?)? = null

    @Keep
    private fun invokeSqlite(id: Int, phase: Int, group: Int, args: Array<ByteArray>): ByteArray? =
        callback?.invoke(id, phase, group, args)
    private val current: Long get() = database.also { check(it != 0L) { "database is not open" } }
    private val readOnly = options["readOnly"]?.jsonPrimitive?.boolean == true

    init {
        var flags = if (readOnly) 1 else 0
        if (options["enableForeignKeyConstraints"]?.jsonPrimitive?.boolean != false) flags = flags or 2
        if (options["enableDoubleQuotedStringLiterals"]?.jsonPrimitive?.boolean == true) flags = flags or 4
        if (options["defensive"]?.jsonPrimitive?.boolean != false) flags = flags or 8
        val timeout = options["timeout"]?.jsonPrimitive?.int ?: 0
        require(initialImage == null || initialImage.size < Int.MAX_VALUE)
        require(file == null || (initialImage == null && sharedVolume == null))
        volume = when {
            sharedVolume != null -> nativeVolume(sharedVolume.volume, 1, null)
            initialImage != null -> nativeVolume(0, 0, initialImage)
            else -> 0L
        }
        try {
            database = nativeOpen(file?.fd ?: -1, flags, timeout, volume)
            check(database != 0L)
        } catch (error: Throwable) {
            if (volume != 0L) nativeVolume(volume, 3, null)
            throw error
        }
    }

    private fun String.encoded() = encodeToByteArray().also { require(it.size < Int.MAX_VALUE) }

    private fun checkCode(rc: Int) {
        if (rc == 0 || rc == 100 || rc == 101) return
        val detail = nativeError(current, rc).decodeToString()
        val code = nativeDbValue(current, 0, 0, 0).toInt()
        val message = if (code == rc) nativeError(current, 0).decodeToString() else detail
        throw SqliteFailure(rc, detail, message)
    }

    val transaction: Boolean get() = nativeDbValue(current, 1, 0, 0) == 0L
    val changes: Long get() = nativeDbValue(current, 2, 0, 0)
    val lastInsertRowid: Long get() = nativeDbValue(current, 3, 0, 0)

    fun changedImage(): ByteArray? =
        if (volume != 0L && !readOnly && !transaction && nativeVolume(volume, 2, null) != 0L) serialize("main") else null

    /** 复制当前命名内存卷实际持有的 WAL，磁盘连接的日志由文件接口直接读取。 */
    fun volumeWal(): ByteArray? = if (volume != 0L) nativeWal(volume) else null

    fun limit(key: Int, value: Int = -1) = nativeDbValue(current, 4, key, value).toInt()

    fun defensive(active: Boolean) = checkCode(nativeDbValue(current, 5, if (active) 1 else 0, 0).toInt())

    @Synchronized
    fun interrupt() {
        if (database != 0L) nativeDbValue(database, 6, 0, 0)
    }

    fun exec(sql: String) = checkCode(nativeExec(current, sql.encoded()))

    fun serialize(schema: String): ByteArray =
        nativeSerialize(current, schema.encoded()) ?: throw IOException("Unable to serialize database")

    fun deserialize(schema: String, data: ByteArray) {
        require(data.size < Int.MAX_VALUE)
        checkCode(nativeDeserialize(current, schema.encoded(), data, readOnly))
    }

    @Synchronized
    override fun close() {
        if (database == 0L) return
        backups.toList().forEach { it.close() }
        sessions.toList().forEach { it.close() }
        statements.toList().forEach { it.close() }
        checkCode(nativeDbValue(database, 7, 0, 0).toInt())
        callback = null
        database = 0L
        if (volume != 0L) volume = nativeVolume(volume, 3, null)
    }

    fun define(id: Int, name: String, arity: Int, flags: Int, kind: Int) {
        require(kind in 0..3 && !name.contains('\u0000'))
        checkCode(nativeFunction(current, id, name.encoded(), arity, flags, kind))
    }

    inner class Session(schema: String, table: String?) : AutoCloseable {
        private var pointer = nativeSession(current, schema.encoded(), table?.encoded())

        init {
            check(pointer != 0L)
            sessions.add(this)
        }

        fun changes(patch: Boolean): ByteArray {
            check(pointer != 0L) { "session is not open" }
            return checkNotNull(nativeChanges(pointer, if (patch) 1 else 0))
        }

        override fun close() {
            if (pointer == 0L) return
            nativeChanges(pointer, 2)
            pointer = 0L
            sessions.remove(this)
        }
    }

    fun applyChangeset(data: ByteArray, id: Int, filter: Boolean): Boolean {
        require(data.size < Int.MAX_VALUE)
        val code = nativeApply(current, data, id, filter)
        if (code == 4) return false
        checkCode(code)
        return true
    }

    inner class Backup(private val source: NativeSqlite, from: String, to: String) : AutoCloseable {
        private var pointer = nativeBackupStart(source.current, current, from.encoded(), to.encoded())

        init {
            if (pointer == 0L) checkCode(nativeDbValue(current, 0, 0, 0).toInt())
            check(pointer != 0L)
            backups.add(this)
            source.backups.add(this)
        }

        fun copy(rate: Int) = buildJsonObject {
            require(rate > 0)
            check(pointer != 0L)
            val rc = nativeBackup(pointer, 0, rate)
            checkCode(rc)
            put("done", rc == 101)
            put("totalPages", nativeBackup(pointer, 1, 0))
            put("remainingPages", nativeBackup(pointer, 2, 0))
        }

        override fun close() {
            if (pointer == 0L) return
            nativeBackup(pointer, 3, 0)
            pointer = 0L
            backups.remove(this)
            source.backups.remove(this)
        }
    }

    inner class Statement(sql: String) : AutoCloseable {
        private var pointer = nativePrepare(current, sql.encoded())
        private val handle: Long get() = pointer.also { check(it != 0L) { "statement has been finalized" } }

        init {
            if (pointer == 0L) {
                checkCode(nativeDbValue(current, 0, 0, 0).toInt())
                throw IllegalArgumentException("The SQL query contains no statements.")
            }
            statements.add(this)
        }

        private fun value(op: Int, index: Int = 0) = nativeValue(handle, op, index)
        private fun name(op: Int, index: Int = 0) = nativeBytes(handle, op, index)?.decodeToString()
        private val columns get() = value(1).toInt()
        val expanded: String get() = checkNotNull(name(7))

        fun wasReprepared() = value(10) != 0L

        fun metadata() = buildJsonObject {
            put("source", name(6))
            put("expanded", expanded)
            put("parameters", buildJsonArray {
                for (index in 1..value(0).toInt()) add(JsonPrimitive(name(0, index)))
            })
            put("columns", buildJsonArray {
                repeat(columns) { index ->
                    add(buildJsonObject {
                        put("column", name(2, index))
                        put("database", name(3, index))
                        put("name", name(1, index))
                        put("table", name(4, index))
                        put("type", name(5, index))
                    })
                }
            })
        }

        fun bind(values: JsonArray) {
            reset()
            checkCode(value(7).toInt())
            for (entry in values) {
                val args = entry.jsonArray
                val index = args[0].jsonPrimitive.int
                val type = args[1].jsonPrimitive.int
                val argument = args.getOrNull(2)?.jsonPrimitive
                val number = when (type) {
                    1 -> checkNotNull(argument).long
                    2 -> checkNotNull(argument).double.toRawBits()
                    else -> 0L
                }
                val bytes = when (type) {
                    3 -> checkNotNull(argument).content.encoded()
                    4 -> Base64.decode(checkNotNull(argument).content, Base64.DEFAULT)
                    else -> null
                }
                require(bytes == null || bytes.size < Int.MAX_VALUE)
                checkCode(nativeBind(handle, index, type, number, bytes))
            }
        }

        fun step(): Boolean {
            val rc = value(2).toInt()
            checkCode(rc)
            return rc == 100
        }

        // 整数以十进制文本过桥，避免 JSON 数字先变成双精度后丢失低位。
        fun row() = buildJsonArray {
            repeat(columns) { index ->
                val type = value(3, index).toInt()
                add(buildJsonArray {
                    add(JsonPrimitive(type))
                    add(when (type) {
                        1 -> JsonPrimitive(value(4, index).toString())
                        2 -> JsonPrimitive(Double.fromBits(value(5, index)).toString())
                        3 -> JsonPrimitive(name(8, index))
                        4 -> JsonPrimitive(Base64.encodeToString(nativeBytes(handle, 9, index), Base64.NO_WRAP))
                        else -> JsonNull
                    })
                })
            }
        }

        fun reset() {
            value(6)
        }

        override fun close() {
            if (pointer == 0L) return
            value(8)
            pointer = 0L
            statements.remove(this)
        }
    }
}
