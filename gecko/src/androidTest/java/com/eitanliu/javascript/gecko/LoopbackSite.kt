package com.eitanliu.javascript.gecko

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue

/** 仅绑定模拟器自身回环地址，不访问外部站点。 */
class LoopbackSite(port: Int = 0, private val redirectTo: String? = null) : AutoCloseable {
    private val server = ServerSocket().apply {
        reuseAddress = true
        bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port))
    }
    private val executor = Executors.newFixedThreadPool(4)
    val requests = LinkedBlockingQueue<String>()
    val origin = "http://127.0.0.1:" + server.localPort

    init {
        executor.execute {
            while (!server.isClosed) {
                try {
                    val socket = server.accept()
                    executor.execute {
                        try {
                            socket.use(::respond)
                        } catch (_: IOException) {
                            // 浏览器可在请求完成前取消预连接。
                        }
                    }
                } catch (error: IOException) {
                    if (!server.isClosed) throw error
                }
            }
        }
    }

    private fun respond(socket: Socket) {
        socket.soTimeout = 2500
        val reader = socket.getInputStream().bufferedReader()
        val request = reader.readLine() ?: return
        val path = request.split(' ').getOrNull(1) ?: return
        val headers = buildMap {
            while (true) {
                val line = reader.readLine()
                if (line.isNullOrEmpty()) break
                put(line.substringBefore(':').lowercase(), line.substringAfter(':').trim())
            }
        }
        val length = headers["content-length"]?.toIntOrNull() ?: 0
        val data = StringBuilder()
        repeat(length.coerceIn(0, 4096)) {
            data.append(reader.read().toChar())
        }
        if (path != "/favicon.ico") requests.offer(path)
        if (path == "/redirect" && redirectTo != null) {
            val headers = "HTTP/1.1 302 Found\r\nLocation: $redirectTo\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().write(headers.encodeToByteArray())
            return
        }
        val html = "<!doctype html><title>$path</title><body>" +
            "<a id=link href='/second'>next</a><a id=blocked href='/blocked'>stop</a>" +
            "<p id=echo>$data</p><p id=header>" + headers["x-example"] + "</p>" +
            "<script>window.initial=window.seed??0</script></body>"
        val bytes = html.encodeToByteArray()
        val cookies = if (path == "/cookies") "Set-Cookie: server=42; Path=/\r\n" else ""
        val response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n" + cookies +
            "Cache-Control: no-cache\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        socket.getOutputStream().apply {
            write(response.encodeToByteArray())
            write(bytes)
            flush()
        }
    }

    override fun close() {
        server.close()
        executor.shutdownNow()
    }
}
