package android.jsruntime.platform

import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import android.util.Base64
import androidx.annotation.Keep
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** 一对仅属于当前会话的伪终端。脚本只能选主从端，不能指定系统描述符。 */
@Keep
class SessionTerminal : AutoCloseable {
    init {
        System.loadLibrary("android_jsruntime_platform")
    }

    private external fun termiosSize(): Int
    private external fun openPair(result: IntArray, saved: ByteArray): Int
    private external fun setMode(slave: Int, saved: ByteArray, mode: Int): Int

    private val saved = ByteArray(termiosSize())
    private val pair = IntArray(4)
    private val master: ParcelFileDescriptor
    private val slave: ParcelFileDescriptor
    @Volatile
    private var closed = false

    init {
        val error = openPair(pair, saved)
        if (error != 0) throw ErrnoException("openpty", error)
        master = ParcelFileDescriptor.adoptFd(pair[0])
        slave = ParcelFileDescriptor.adoptFd(pair[1])
    }

    fun describe() = buildJsonObject {
        put("columns", pair[2])
        put("rows", pair[3])
    }

    @Synchronized
    private fun duplicate(endpoint: Int): ParcelFileDescriptor {
        check(!closed)
        val port = when (endpoint) {
            0 -> master
            1 -> slave
            else -> throw SecurityException("Unknown PTY endpoint")
        }
        return ParcelFileDescriptor.dup(port.fileDescriptor)
    }

    @Synchronized
    private fun mode(value: Int) {
        check(!closed)
        val error = setMode(slave.fd, saved, value)
        if (error != 0) throw ErrnoException("tcsetattr", error)
    }

    suspend fun perform(args: JsonArray): JsonElement {
        val action = args[0].jsonPrimitive.content
        if (action == "mode") {
            mode(args[1].jsonPrimitive.int)
            return JsonNull
        }
        require(action == "read" || action == "write")
        val reading = action == "read"
        return withContext(Dispatchers.IO) {
            duplicate(args[1].jsonPrimitive.int).use { descriptor ->
                val file = descriptor.fileDescriptor
                val poll = StructPollfd().apply {
                    fd = file
                    events = (if (reading) OsConstants.POLLIN else OsConstants.POLLOUT).toShort()
                }
                val bytes = if (reading) ByteArray(8192) else Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT)
                var offset = 0
                while (reading || offset < bytes.size) {
                    ensureActive()
                    // 主从端可能各有未完成的读操作。原始描述符关闭后，副本仍然彼此保持打开。
                    check(!closed) { "Terminal closed" }
                    try {
                        // 使用非阻塞 I/O，空闲时周期性检查协程取消。持有独立副本，避免关闭时编号被复用。
                        if (Os.poll(arrayOf(poll), 100) == 0) continue
                        ensureActive()
                        check(!closed) { "Terminal closed" }
                        if (reading) {
                            val count = Os.read(file, bytes, 0, bytes.size)
                            if (count == 0) return@withContext JsonNull
                            return@withContext JsonPrimitive(Base64.encodeToString(bytes, 0, count, Base64.NO_WRAP))
                        }
                        offset += Os.write(file, bytes, offset, bytes.size - offset)
                    } catch (error: ErrnoException) {
                        if (error.errno != OsConstants.EAGAIN && error.errno != OsConstants.EINTR) throw error
                    }
                }
                JsonPrimitive(offset)
            }
        }
    }

    @Synchronized
    override fun close() {
        if (closed) return
        closed = true
        try {
            master.close()
        } finally {
            slave.close()
        }
    }
}
