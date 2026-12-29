package android.jsruntime.bridge

import android.jsruntime.net.http.NetworkAccess
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/** 管理一个脚本会话的 HTTP 请求。取消会释放对应请求和响应流，关闭不会更改来源授权。 */
class HostHttp(private val access: NetworkAccess?) : AutoCloseable {
    private val network = access?.Session()

    suspend fun perform(id: Long, method: String, args: JsonArray, sent: () -> Unit): JsonElement? {
        if (method == "fetchClose") {
            network?.cancel(args.single().jsonPrimitive.long)
            return null
        }
        if (method == "authorizeHttp") {
            checkNotNull(access) { "Network access denied" }.authorize(args)
            return null
        }
        val session = checkNotNull(network) { "Network access denied" }
        return when (method) {
            "fetch" -> session.fetch(args)
            "fetchStream" -> session.fetchStream(id, args, sent.takeIf { args.getOrNull(7) == JsonPrimitive(true) })
            "fetchWrite" -> {
                session.write(args.first().jsonPrimitive.long, args[1].jsonPrimitive.contentOrNull)
                null
            }
            "fetchRead" -> {
                val handle = args.first().jsonPrimitive.long
                if (args.getOrNull(1) == JsonPrimitive(true)) session.readHttp(handle) else session.read(handle)
            }
            else -> error("Unknown operation")
        }
    }

    fun cancel(id: Long) {
        network?.cancel(id)
    }

    override fun close() {
        network?.close()
    }
}
