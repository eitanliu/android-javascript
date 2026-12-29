package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.http.HttpClientFixture.headers
import android.jsruntime.net.http.HttpClientFixture.server
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException

class NetworkTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 立即关闭和等待响应头时关闭各收到一次异步错误，打开后或收到消息后关闭只释放连接。
    @Test
    fun closeEventSourceAtDifferentStages() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val pending = CompletableDeferred<Unit>()
            val options = SessionOptions(
                experimentalEventSource = true,
                networkAccess = NetworkAccess(setOf(origin)),
                functions = mapOf("received" to {
                    pending.await()
                    JsonNull
                }),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val peer = async(Dispatchers.IO) {
                        for (phase in listOf("pending", "open", "message")) {
                            server.accept().use { socket ->
                                socket.soTimeout = 5000
                                val input = socket.getInputStream().bufferedReader()
                                assertEquals("GET /$phase HTTP/1.1", input.readLine())
                                assertEquals("text/event-stream", input.headers()["accept"])
                                if (phase == "pending") {
                                    pending.complete(Unit)
                                } else {
                                    val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                                    socket.getOutputStream().write((head + "data: value\n\n").encodeToByteArray())
                                }
                                try {
                                    assertEquals(-1, input.read())
                                } catch (_: SocketException) {
                                    // 客户端取消时也可能复位连接。
                                }
                            }
                        }
                    }
                    val result = session.execute(
                        """
                        const trace = []
                        for (const phase of ['immediate', 'pending', 'open', 'message']) {
                          const done = Promise.withResolvers()
                          const source = new EventSource('$origin/' + phase)
                          source.onopen = source.onmessage = source.onerror = event => {
                            trace.push([phase, event.type, source.readyState])
                            if (event.type === phase || event.type === 'error') {
                              source.close()
                              done.resolve()
                            }
                          }
                          if (phase === 'pending') await host.received()
                          if (phase === 'pending' || phase === 'immediate') {
                            source.close()
                            source.close()
                            trace.push([phase, 'closed', source.readyState])
                          }
                          await done.promise
                          await new Promise(resolve => setImmediate(resolve))
                        }
                        trace
                        """.trimIndent(),
                    )
                    peer.await()
                    assertEquals(
                        """[["immediate","closed",2],["immediate","error",2],["pending","closed",2],["pending","error",2],["open","open",1],["message","open",1],["message","message",1]]""",
                        result,
                    )
                }
            }
        }
    }

    // 接到 bodySent 才发响应头，接到第一个响应块的通知才发尾段和尾字段，验证实际流式顺序。
    @Test
    fun fetchDiagnostics() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val sent = CompletableDeferred<Unit>()
            val first = CompletableDeferred<Unit>()
            val source = context.assets.open("audit/fetch-diagnostics.cjs").bufferedReader().use { it.readText() }
            val options = SessionOptions(
                modules = mapOf("check.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin)),
                functions = mapOf("seen" to { data ->
                    when (data.single().jsonPrimitive.content) {
                        "sent" -> sent.complete(Unit)
                        "first" -> first.complete(Unit)
                    }
                    JsonNull
                }),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val peer = async(Dispatchers.IO) {
                        server.accept().use { socket ->
                            socket.soTimeout = 5000
                            val input = socket.getInputStream().bufferedReader()
                            assertEquals("POST /stream?value=1 HTTP/1.1", input.readLine())
                            val fields = input.headers()
                            assertEquals("*/*", fields["accept"])
                            assertEquals("*", fields["accept-language"])
                            assertEquals("cors", fields["sec-fetch-mode"])
                            assertEquals("node", fields["user-agent"])
                            assertEquals("hello", CharArray(5) { input.read().toChar() }.concatToString())
                            withTimeout(5000) { sent.await() }
                            val output = socket.getOutputStream().bufferedWriter()
                            output.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n")
                            output.write("Transfer-Encoding: chunked\r\nTrailer: X-End\r\nConnection: close\r\n\r\n")
                            output.write("5\r\nfirst\r\n")
                            output.flush()
                            withTimeout(5000) { first.await() }
                            output.write("6\r\nsecond\r\n0\r\nX-End: done\r\n\r\n")
                            output.flush()
                        }
                    }
                    assertEquals("ok", session.execute("await require('./check.cjs')('$origin', host.seen)"))
                    peer.await()
                }
            }
        }
    }

    // 实际上传两块，保留显式请求头，响应中断后不再发布结束事件。
    @Test
    fun abortFetchDiagnostics() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val source = context.assets.open("audit/fetch-diagnostics.cjs").bufferedReader().use { it.readText() }
            val options = SessionOptions(
                modules = mapOf("check.cjs" to source),
                networkAccess = NetworkAccess(setOf(origin)),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val peer = async(Dispatchers.IO) {
                        server.accept().use { socket ->
                            socket.soTimeout = 5000
                            val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                            assertEquals("POST /cancel HTTP/1.1", input.readLine())
                            val headers = input.headers()
                            assertEquals("client", headers["user-agent"])
                            assertEquals("zh", headers["accept-language"])
                            assertEquals("text/plain", headers["accept"])
                            assertEquals("chunked", headers["transfer-encoding"])
                            val body = mutableListOf<Int>()
                            while (true) {
                                val size = input.readLine().toInt(16)
                                repeat(size) { body.add(input.read()) }
                                assertEquals("", input.readLine())
                                if (size == 0) break
                            }
                            assertEquals(listOf(1, 2, 3, 4, 5), body)
                            val output = socket.getOutputStream()
                            output.write("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nhello".encodeToByteArray())
                            output.flush()
                            try {
                                assertEquals(-1, input.read())
                            } catch (_: SocketException) {
                                // 取消后也可能直接复位连接。
                            }
                        }
                    }
                    assertEquals("ok", session.execute("await require('./check.cjs').cancel('$origin')"))
                    peer.await()
                }
            }
        }
    }

    // 本地回显服务核对 POST 的路径、查询参数、请求头和原始字节，响应 Cookie 不在请求间共享。
    @Test
    fun postAndReadBody() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val received = async(Dispatchers.IO) {
                List(2) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                        val line = input.readLine()
                        val headers = input.headers()
                        assertFalse("cookie" in headers)
                        val body = if (line.startsWith("POST /node")) {
                            assertEquals("chunked", headers["transfer-encoding"])
                            assertFalse("content-length" in headers)
                            val chunks = buildList {
                                while (true) {
                                    val size = input.readLine().toInt(16)
                                    if (size == 0) break
                                    add(ByteArray(size) { input.read().also { check(it >= 0) }.toByte() }.decodeToString())
                                    assertEquals("", input.readLine())
                                }
                            }
                            assertEquals("", input.readLine())
                            assertEquals(listOf("hello ", "world"), chunks)
                            chunks.joinToString("").toByteArray()
                        } else {
                            ByteArray(headers.getValue("content-length").toInt()) {
                                input.read().also { check(it >= 0) }.toByte()
                            }
                        }
                        val response = "HTTP/1.1 201 Created\r\nContent-Length: ${body.size}\r\n" +
                            "X-Reply: ok\r\nSet-Cookie: private=1\r\nConnection: close\r\n\r\n"
                        socket.getOutputStream().apply {
                            write(response.toByteArray())
                            write(body)
                        }
                        Triple(line, headers["x-request"], body.decodeToString())
                    }
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)))
                runtime.openSession(options).use { session ->
                    val fetch = session.execute(
                        """
                        const request = new Request('$origin/fetch', {
                          method: 'POST',
                          headers: { 'X-Request': 'fetch' },
                          body: '你好'
                        })
                        const response = await fetch(request)
                        const copy = response.clone()
                        ;[request.bodyUsed, response.status, response.headers.get('X-Reply'),
                          response.headers.getSetCookie(), await response.text(), await copy.text()]
                        """.trimIndent(),
                    )
                    assertEquals("""[true,201,"ok",["private=1"],"你好","你好"]""", fetch)
                    val node = session.execute(
                        """
                        new Promise((resolve, reject) => {
                          const req = require('node:http').request({
                            hostname: '127.0.0.1',
                            port: ${server.localPort},
                            method: 'POST',
                            path: '/node?param=a?b'
                          }, res => {
                            const chunks = []
                            res.on('data', bytes => chunks.push(bytes))
                            res.on('end', () => resolve(Buffer.concat(chunks).toString()))
                          })
                          req.on('error', reject)
                          req.setHeader('X-Request', 'node')
                          req.write('hello ', () => req.end('world'))
                        })
                        """.trimIndent(),
                    )
                    assertEquals("hello world", node)
                }
            }
            assertEquals(
                listOf(
                    Triple("POST /fetch HTTP/1.1", "fetch", "你好"),
                    Triple("POST /node?param=a?b HTTP/1.1", "node", "hello world"),
                ),
                received.await(),
            )
        }
    }

    // 回显实际发送的多段表单和分隔符，验证重复字段、中文与非文本文件。
    @Test
    fun roundTripFormData() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val received = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                    assertEquals("POST /upload HTTP/1.1", input.readLine())
                    val headers = input.headers()
                    val type = headers.getValue("content-type")
                    assertTrue(type.startsWith("multipart/form-data; boundary="))
                    val body = ByteArray(headers.getValue("content-length").toInt()) {
                        input.read().also { check(it >= 0) }.toByte()
                    }
                    val wire = body.toString(Charsets.ISO_8859_1)
                    assertTrue(wire.startsWith("--" + type.substringAfter("boundary=") + "\r\n"))
                    assertTrue(wire.contains("name=\"upload\"; filename=\"image.bin\""))
                    assertTrue(wire.contains("\r\n\r\n\u0000\u00ff*\r\n"))
                    val head = "HTTP/1.1 200 OK\r\nContent-Type: $type\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                    with(socket.getOutputStream()) {
                        write(head.toByteArray())
                        write(body)
                    }
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)), timeoutMillis = 10000)
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const form = new FormData()
                        form.append('part', '中文')
                        form.append('part', 'Pi')
                        form.append('upload', new Blob([Uint8Array.of(0, 255, 42)]), 'image.bin')
                        const reply = await fetch('$origin/upload', { method: 'POST', body: form })
                        const echoed = await reply.formData()
                        const file = echoed.get('upload')
                        ;[...echoed.getAll('part'), file.name, ...await file.bytes()]
                        """.trimIndent(),
                    )
                    assertEquals("""["中文","Pi","image.bin",0,255,42]""", result)
                }
            }
            received.await()
        }
    }

    // 在尚未交付下一块时，取消读者和直接销毁会话都会中断真实网络读取。
    @Test
    fun releaseStreamingResponse() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)), timeoutMillis = 10000)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (cancelReader in listOf(true, false)) {
                    val disconnected = async(Dispatchers.IO) {
                        server.accept().use { peer ->
                            peer.soTimeout = 5000
                            val input = peer.getInputStream().bufferedReader()
                            assertEquals("GET /stream HTTP/1.1", input.readLine())
                            input.headers()
                            val response = "HTTP/1.1 200 OK\r\nContent-Length: 42\r\nConnection: close\r\n\r\nx"
                            peer.getOutputStream().write(response.toByteArray())
                            try {
                                input.read() == -1
                            } catch (_: SocketException) {
                                true
                            }
                        }
                    }
                    runtime.openSession(options).use { session ->
                        val first = session.execute(
                            """
                            const reply = await fetch('$origin/stream')
                            const reader = globalThis.reader = reply.body.getReader()
                            const first = await reader.read()
                            globalThis.pending = reader.read()
                            ;[reply.bodyUsed, first.value[0]]
                            """.trimIndent(),
                        )
                        assertEquals("[true,120]", first)
                        if (cancelReader) {
                            assertEquals("true", session.execute("await reader.cancel(); (await pending).done"))
                            assertTrue(withTimeout(5000) { disconnected.await() })
                        }
                    }
                    if (!cancelReader) assertTrue(withTimeout(5000) { disconnected.await() })
                }
            }
        }
    }

    // 等服务端收到完整请求后中断，验证实际连接断开且原会话仍可执行脚本。
    @Test
    fun abortInFlight() = runBlocking {
        server().use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            val accepted = CompletableDeferred<Unit>()
            val disconnected = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    assertEquals("GET /wait HTTP/1.1", input.readLine())
                    input.headers()
                    accepted.complete(Unit)
                    try {
                        input.read() == -1
                    } catch (_: SocketException) {
                        true
                    }
                }
            }
            val options = SessionOptions(
                networkAccess = NetworkAccess(setOf(origin)),
                functions = mapOf("accepted" to {
                    accepted.await()
                    JsonNull
                }),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const controller = new AbortController()
                        const response = fetch('$origin/wait', {signal: controller.signal})
                        await host.accepted()
                        controller.abort()
                        response.catch(error => error.name)
                        """.trimIndent(),
                    )
                    assertEquals("AbortError", result)
                    assertTrue(withTimeout(5000) { disconnected.await() })
                    assertEquals("42", session.execute("await Promise.resolve(42)"))
                }
            }
        }
    }

    // 仅向本地测试服务器发请求，验证来源、重定向、大响应、取消和 Node 响应事件。
    @Test
    fun httpCapabilities() = runBlocking {
        ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            server.soTimeout = 15_000
            val serving = launch(Dispatchers.IO) {
                repeat(4) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val reader = socket.getInputStream().bufferedReader()
                        val path = reader.readLine().split(" ")[1]
                        while (!reader.readLine().isNullOrBlank()) {
                            // 消费请求头，测试服务仅接收 GET。
                        }
                        val status = if (path == "/redirect") "302 Found\r\nLocation: $origin/other" else "200 OK"
                        val body = if (path == "/large") "x".repeat(1024 * 1024 + 1) else """{"value":42}"""
                        socket.getOutputStream().write(
                            "HTTP/1.1 $status\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray(),
                        )
                    }
                }
            }
            val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)))
            try {
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(options).use { session ->
                        assertEquals("42", session.execute("return (await (await fetch('$origin/')).json()).value"))
                        assertEquals("302", session.execute("return (await fetch('$origin/redirect')).status"))
                        assertEquals("1048577", session.execute("(await (await fetch('$origin/large')).arrayBuffer()).byteLength"))
                        assertEquals("Network origin denied", session.evaluate("fetch('http://localhost:${server.localPort}').catch(e => e.message)"))
                        val result = session.execute(
                            """
                            return new Promise((resolve, reject) => {
                              require('node:http').get('$origin/node', res => {
                                let data = ''
                                res.setEncoding('utf8')
                                res.on('data', chunk => data += chunk)
                                res.on('end', () => resolve(JSON.parse(data).value))
                              }).on('error', reject)
                            })
                            """.trimIndent(),
                        )
                        assertEquals("42", result)
                        assertEquals("AbortError", session.execute(
                            """
                            const c = new AbortController()
                            c.abort()
                            return fetch('$origin', {signal: c.signal}).catch(e => e.name)
                            """.trimIndent(),
                        ))
                    }
                }
            } finally {
                serving.cancel()
            }
        }
    }
}
