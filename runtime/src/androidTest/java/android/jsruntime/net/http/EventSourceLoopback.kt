package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.system.ErrnoException
import android.system.OsConstants
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.BufferedReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.atomic.AtomicReference

// 只为这个 HTTP 源开放会话网络权限。第一次正常断流，第二次验证客户端主动关闭尚未结束的响应。
suspend fun runEventSourceLoopback(runtime: JavaScriptRuntime, test: JsonObject): JsonObject = coroutineScope {
    val timeout = test.getValue("timeoutMs").jsonPrimitive.int
    val host = "127.0.0.1"
    ServerSocket(0, 1, InetAddress.getByName(host)).use { server ->
        server.soTimeout = timeout
        val port = server.localPort
        val options = SessionOptions(
            experimentalEventSource = true,
            networkAccess = NetworkAccess(setOf("http://$host:$port")),
            timeoutMillis = timeout.toLong(),
        )
        runtime.openSession(options).use { session ->
            val active = AtomicReference<Socket?>()
            val peer = async(Dispatchers.IO) {
                fun accept() = server.accept().also { socket ->
                    active.set(socket)
                    socket.soTimeout = timeout
                }
                accept().use { socket -> serveEvents(socket, resumed = false) }
                accept().use { socket -> observeClose(serveEvents(socket, resumed = true)) }
            }
            try {
                val source = test.getValue("source").jsonPrimitive.content
                val value = session.execute("const eventSourcePort = $port\n$source")
                val record = Json.parseToJsonElement(value).jsonObject
                if (record.getValue("status").jsonPrimitive.content == "pass") {
                    JsonObject(record + ("peerClose" to JsonPrimitive(peer.await())))
                } else record
            } finally {
                peer.cancel()
                server.close()
                active.get()?.close()
            }
        }
    }
}

// 第二条响应保持打开。仅在完整写入恢复事件后等待客户端断开，提前失败和超时仍向外抛出。
private fun observeClose(input: BufferedReader): String = try {
    check(input.read() == -1) { "Unexpected bytes after EventSource.close()" }
    "eof"
} catch (failure: SocketException) {
    val cause = failure.cause as? ErrnoException
    if (cause?.errno != OsConstants.ECONNRESET &&
        failure.message != "Connection reset" && failure.message != "Connection reset by peer"
    ) throw failure
    "reset"
}

private fun serveEvents(socket: Socket, resumed: Boolean): BufferedReader {
    val input = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
    check(input.readLine() == "GET /events HTTP/1.1")
    val headers = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }.associate {
        it.substringBefore(':').lowercase() to it.substringAfter(':').trim()
    }
    check(headers["host"] == "127.0.0.1:${socket.localPort}")
    check(headers["accept"] == "text/event-stream")
    check(headers["last-event-id"] == if (resumed) "one" else null)
    val output = socket.getOutputStream()
    fun write(text: String) = output.write(text.toByteArray(Charsets.UTF_8))
    fun chunk(bytes: ByteArray) {
        write(bytes.size.toString(16) + "\r\n")
        output.write(bytes)
        write("\r\n")
        output.flush()
    }
    write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=UTF-8\r\n")
    write("Connection: close\r\nTransfer-Encoding: chunked\r\n\r\n")
    if (resumed) {
        chunk("data: resumed\n\n".toByteArray())
    } else {
        val body = "\uFEFF: hi\r\nretry: 20\r\nid: one\r\ndata: 雪\r\ndata: two\r\n\r\nevent: sample\ndata: hello\n\n".toByteArray()
        val split = body.indexOf(0xe9.toByte()) + 1
        chunk(body.copyOfRange(0, split))
        chunk(body.copyOfRange(split, body.size))
        write("0\r\n\r\n")
        output.flush()
    }
    return input
}
