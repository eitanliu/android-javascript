package com.eitanliu.javascript.webview

import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

/** 使用两个不同的回环端口模拟跨站导航，所有请求都留在测试设备内。 */
class PageSite(redirectTo: String = "/start") : AutoCloseable {
    private val server = ServerSocket(0, 0, InetAddress.getByName("127.0.0.1"))
    private val workers = Executors.newFixedThreadPool(4)
    val origin = "http://127.0.0.1:${server.localPort}"

    init {
        workers.execute {
            while (!server.isClosed) {
                val socket = try {
                    server.accept()
                } catch (error: IOException) {
                    if (server.isClosed) break else throw error
                }
                workers.execute {
                    try {
                        socket.use { respond(it, redirectTo) }
                    } catch (_: IOException) {
                        // 导航可以取消浏览器的预连接或未完成的请求。
                    }
                }
            }
        }
    }

    private fun respond(socket: Socket, redirectTo: String) {
        socket.soTimeout = 3000
        val input = socket.getInputStream().bufferedReader()
        val path = input.readLine()?.split(' ')?.getOrNull(1) ?: return
        while (!input.readLine().isNullOrEmpty()) continue
        val status = when (path) {
            "/redirect" -> "302 Found\r\nLocation: $redirectTo"
            "/missing" -> "404 Not Found"
            else -> "200 OK"
        }
        val mime = if (path == "/asset.js") "text/javascript" else "text/html"
        val body = when (path) {
            "/asset.js" -> "window.loadedAsset = 42"
            "/value" -> "42"
            else -> """
                <!doctype html>
                <title>$path</title>
                <script>window.initial = window.seed ?? 0</script>
                <script src="/asset.js"></script>
                <img src="/missing">
                <a href="next?x=1#part">Next</a>
            """.trimIndent()
        }.encodeToByteArray()
        val headers = "HTTP/1.1 $status\r\nContent-Type: $mime; charset=utf-8\r\n" +
            "Access-Control-Allow-Origin: *\r\nCache-Control: no-store\r\n" +
            "Content-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        socket.getOutputStream().apply {
            write(headers.encodeToByteArray())
            write(body)
            flush()
        }
    }

    override fun close() {
        server.close()
        workers.shutdownNow()
    }
}
