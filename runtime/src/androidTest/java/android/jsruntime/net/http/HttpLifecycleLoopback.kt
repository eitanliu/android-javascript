package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicReference

// 每例只允许连接本次创建的回环端点。客户端以收到响应为取消条件，服务端等待对端完成关闭。
suspend fun runHttpLifecycle(runtime: JavaScriptRuntime, test: JsonObject): JsonObject = coroutineScope {
    val actions = listOf("abort", "destroy", "reason", "signal")
    val modes = actions + listOf("peer-close", "complete") + actions.map { "partial-$it" }
    val id = test.getValue("id").jsonPrimitive.content
    val scenario = modes.single { id == "integration/http-lifecycle-$it" }
    val host = "127.0.0.1"
    val timeout = test.getValue("timeoutMs").jsonPrimitive.int
    ServerSocket(0, 1, InetAddress.getByName(host)).use { server ->
        server.soTimeout = timeout
        val port = server.localPort
        val options = SessionOptions(
            networkAccess = NetworkAccess(setOf("http://$host:$port")),
            socketAccess = SocketAccess(setOf(SocketEndpoint(host, port, Transport.TCP))),
            timeoutMillis = timeout.toLong(),
        )
        runtime.openSession(options).use { session ->
            val accepted = AtomicReference<Socket?>()
            val peer = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    accepted.set(socket)
                    socket.soTimeout = timeout
                    serveLifecycle(socket, scenario)
                }
            }
            try {
                val source = test.getValue("source").jsonPrimitive.content
                val result = session.execute("const httpLifecyclePort = $port\n$source")
                val record = Json.parseToJsonElement(result).jsonObject
                if (record.getValue("status").jsonPrimitive.content == "pass") peer.await()
                record
            } finally {
                peer.cancel()
                server.close()
                accepted.get()?.close()
            }
        }
    }
}

private fun serveLifecycle(socket: Socket, scenario: String) {
    val input = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
    check(input.readLine() == "GET /lifecycle HTTP/1.1")
    val headers = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }
    check(headers.toList().any { it.equals("Host: 127.0.0.1:${socket.localPort}", ignoreCase = true) })
    val reply = when {
        scenario == "complete" -> "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndone"
        scenario.startsWith("partial-") -> "HTTP/1.1 200 OK\r\nContent-Length: 400\r\n\r\nstart"
        else -> "HTTP/1.1 100 Continue\r\n\r\n"
    }
    val output = socket.getOutputStream()
    output.write(reply.toByteArray(Charsets.US_ASCII))
    output.flush()
    if (scenario == "complete" || scenario == "peer-close") socket.shutdownOutput()
    check(input.read() == -1)
}
