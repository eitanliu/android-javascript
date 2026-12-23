package com.eitanliu.javascript

import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.decodeBase64

/** 只允许明确的 ws 或 wss 来源；不会继承 HTTP、DNS 或 TCP 授权。 */
class WebSocketAccess(origins: Set<String>) {
    private fun parse(value: String): HttpUrl {
        val url = when {
            value.startsWith("ws://") -> "http://" + value.removePrefix("ws://")
            value.startsWith("wss://") -> "https://" + value.removePrefix("wss://")
            else -> error("Expected ws or wss")
        }.toHttpUrl()
        require(url.username.isEmpty() && url.password.isEmpty() && url.fragment == null)
        return url
    }

    private val allowed = origins.map {
        val url = parse(it)
        require(url.encodedPath == "/" && url.query == null)
        Triple(url.scheme, url.host, url.port)
    }.toSet()

    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .build()

    fun open(value: String, protocols: List<String>, listener: WebSocketListener): WebSocket {
        val url = parse(value)
        if (Triple(url.scheme, url.host, url.port) !in allowed) throw SecurityException("WebSocket origin denied")
        val request = Request.Builder().url(url)
        if (protocols.isNotEmpty()) {
            require(protocols.distinct().size == protocols.size && protocols.all { it.matches(Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")) })
            request.header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
        }
        return client.newWebSocket(request.build(), listener)
    }
}

private class WebSocketEvents(private val protocols: List<String>) : WebSocketListener() {
    val events = Channel<JsonObject>(16)
    lateinit var socket: WebSocket

    private fun emit(peer: WebSocket, value: JsonObject) {
        if (events.trySend(value).isFailure) {
            events.close(IllegalStateException("WebSocket receive queue full"))
            peer.cancel()
        }
    }

    override fun onOpen(webSocket: WebSocket, response: Response) {
        val selected = response.header("Sec-WebSocket-Protocol").orEmpty()
        if ((selected.isEmpty() && protocols.isNotEmpty()) || (selected.isNotEmpty() && selected !in protocols)) {
            events.close(IllegalStateException("Unexpected WebSocket protocol"))
            webSocket.cancel()
            return
        }
        emit(webSocket, buildJsonObject {
            put("type", "open")
            put("protocol", selected)
            put("extensions", response.header("Sec-WebSocket-Extensions").orEmpty())
        })
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
        if (text.toByteArray().size > 1024 * 1024) {
            webSocket.close(1009, "Message too large")
            return
        }
        emit(webSocket, buildJsonObject {
            put("type", "message")
            put("text", text)
        })
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (bytes.size > 1024 * 1024) {
            webSocket.close(1009, "Message too large")
            return
        }
        emit(webSocket, buildJsonObject {
            put("type", "message")
            put("bytes", bytes.base64())
        })
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(if (code == 1005) 1000 else code, reason)
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        emit(webSocket, buildJsonObject {
            put("type", "close")
            put("code", code)
            put("reason", reason)
        })
        events.close()
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        events.close(IllegalStateException("WebSocket connection failed", t))
    }
}

/** 保持每个会话独立的连接和有界消息队列。 */
class SessionWebSockets(private val access: WebSocketAccess) : AutoCloseable {
    private val peers = mutableMapOf<Long, WebSocketEvents>()
    private var closed = false

    suspend fun perform(callId: Long, args: JsonArray): JsonElement {
        val method = args.first().jsonPrimitive.content
        if (method == "open") {
            val protocols = args[2].jsonArray.map { it.jsonPrimitive.content }
            val listener = WebSocketEvents(protocols)
            synchronized(peers) {
                check(!closed && peers.size < 8) { "No available WebSocket slots" }
                listener.socket = access.open(args[1].jsonPrimitive.content, protocols, listener)
                peers[callId] = listener
            }
            return JsonPrimitive(callId)
        }
        val id = args[1].jsonPrimitive.long
        val peer = synchronized(peers) { peers[id] } ?: error("WebSocket closed")
        when (method) {
            "discard" -> {
                synchronized(peers) { peers.remove(id) }
                peer.events.cancel()
                peer.socket.cancel()
            }
            "next" -> {
                try {
                    val value = peer.events.receive()
                    if (value["type"]?.jsonPrimitive?.content == "close") synchronized(peers) { peers.remove(id) }
                    return value
                } catch (error: Exception) {
                    synchronized(peers) { peers.remove(id) }
                    peer.socket.cancel()
                    throw error
                }
            }
            "close" -> peer.socket.close(args[2].jsonPrimitive.long.toInt(), args[3].jsonPrimitive.content)
            "text" -> {
                val text = args[2].jsonPrimitive.content
                require(text.toByteArray().size <= 1024 * 1024)
                check(peer.socket.send(text))
            }
            "bytes" -> {
                val bytes = requireNotNull(args[2].jsonPrimitive.content.decodeBase64())
                require(bytes.size <= 1024 * 1024)
                check(peer.socket.send(bytes))
            }
            else -> error("Invalid WebSocket operation")
        }
        return JsonNull
    }

    override fun close() {
        synchronized(peers) {
            closed = true
            for (peer in peers.values) {
                peer.events.cancel()
                peer.socket.cancel()
            }
            peers.clear()
        }
    }
}
