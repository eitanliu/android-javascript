package android.jsruntime.net.http

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Call
import okhttp3.Response

/**
 * 每个脚本会话持有自己的 HTTP 响应体，编号来自本次请求。只在脚本读取时等待网络。
 * 读取失败、取消或关闭会话时释放响应。若读取正在阻塞，先取消请求并由该读者关闭数据源。
 */
class FetchBodies : AutoCloseable {
    private class Entry(val call: Call, val response: Response) {
        var reading = false
    }

    private val entries = mutableMapOf<Long, Entry>()
    private var closed = false

    @Synchronized
    fun open(id: Long, call: Call, response: Response) {
        check(!closed && !call.isCanceled()) { "Request cancelled" }
        check(id !in entries)
        entries[id] = Entry(call, response)
    }

    suspend fun read(id: Long) = next(id, false) as JsonPrimitive

    /** 普通分块为 Base64 字符串。只有流结束后才可读取 HTTP 尾部字段，空数组也表示正文已结束。 */
    suspend fun readHttp(id: Long) = next(id, true)

    private suspend fun next(id: Long, trailers: Boolean): JsonElement = withContext(Dispatchers.IO) {
        val entry = synchronized(this@FetchBodies) {
            check(!closed) { "Session closed" }
            val current = checkNotNull(entries[id]) { "Response body closed" }
            check(!current.reading) { "Response body locked" }
            current.reading = true
            current
        }
        var more = false
        try {
            val buffer = ByteArray(32 * 1024)
            val count = entry.response.body.source().read(buffer)
            if (count < 0) {
                if (trailers) entry.response.trailers().httpFields() else JsonNull
            } else {
                val chunk = JsonPrimitive(Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP))
                more = true
                chunk
            }
        } finally {
            val release = synchronized(this@FetchBodies) {
                entry.reading = false
                if (!more) entries.remove(id)
                id !in entries
            }
            if (release) entry.response.close()
        }
    }

    fun cancel(id: Long) {
        val (entry, reading) = synchronized(this) {
            val current = entries.remove(id) ?: return
            current to current.reading
        }
        entry.call.cancel()
        if (!reading) entry.response.close()
    }

    override fun close() {
        val pending = synchronized(this) {
            closed = true
            entries.keys.toList()
        }
        if (pending.isNotEmpty()) Dispatchers.IO.asExecutor().execute { pending.forEach(::cancel) }
    }
}
