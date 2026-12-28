package android.jsruntime.bridge

import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.Proxy
import java.net.URI

// 仅用于独立的调试回环用例。只接受该测试脚本提供的本机目标，不转发任意命令或请求。
class InspectorLoopbackClient : AutoCloseable {
    private val client = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .build()

    suspend fun resume(arguments: JsonArray): JsonElement {
        val target = URI(arguments.single().jsonPrimitive.content)
        check(target.scheme == "ws" && target.port in 1..65535)
        check(target.rawAuthority == "127.0.0.1:${target.port}" && target.rawQuery == null && target.rawFragment == null)
        check(target.rawPath.matches(Regex("/[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}")))
        val request = Request.Builder().url(target.toString()).build()
        val done = CompletableDeferred<JsonElement>()
        val socket = client.newWebSocket(request, object : WebSocketListener() {
            private var value: JsonElement? = null

            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send("""{"id":1,"method":"Runtime.runIfWaitingForDebugger"}""")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val reply = Json.parseToJsonElement(text).jsonObject
                    check("error" !in reply)
                    when (reply["id"]?.jsonPrimitive?.int) {
                        1 -> webSocket.send("""{"id":2,"method":"Runtime.evaluate","params":{"expression":"6 * 7"}}""")
                        2 -> {
                            val response = reply.getValue("result").jsonObject.getValue("result").jsonObject
                            value = response.getValue("value")
                            webSocket.close(1000, "done")
                        }
                    }
                } catch (error: Exception) {
                    done.completeExceptionally(error)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                val result = value
                if (result == null) done.completeExceptionally(IllegalStateException("Inspector closed without a result"))
                else done.complete(result)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                done.completeExceptionally(IllegalStateException("Inspector loopback failed"))
            }
        })
        try {
            return done.await()
        } finally {
            socket.cancel()
        }
    }

    override fun close() {
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }
}
