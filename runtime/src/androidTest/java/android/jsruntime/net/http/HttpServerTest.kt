package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.ServerFixture.connect
import android.jsruntime.net.ServerFixture.credentials
import android.jsruntime.net.ServerFixture.startServer
import android.jsruntime.net.ServerFixture.stopServer
import android.jsruntime.net.SocketAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader

class HttpServerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 已知长度的 ASCII 测试报文读到帧边界即返回，不能把连接终止当作分块响应的结束标志。
    private fun BufferedReader.readFrame(count: Int): String = buildString(count) {
        repeat(count) {
            val next = this@readFrame.read()
            check(next >= 0) { "Unexpected HTTP EOF" }
            append(next.toChar())
        }
    }

    // HTTP 和 HTTPS 都能读取客户端路径、请求头、二进制分块及响应状态。
    @Test
    fun httpAndHttpsRequests() = runBlocking {
        val (service, client) = credentials()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0), ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                for (name in listOf("http", "https")) {
                    val port = session.startServer(
                        name,
                        """
                        async (req, res) => {
                          const body = await require('stream/consumers').buffer(req)
                          res.writeHead(201, {
                            'X-Reply': req.headers['x-request'],
                            'X-Trailer': req.trailers['x-extra'],
                            'X-Repeat': req.headersDistinct['x-repeat'].join('-')
                          })
                          res.write(req.method + ' ' + req.url + ' ')
                          res.end(body.toString('hex'))
                        }
                        """.trimIndent(),
                    )
                    connect(port, if (name == "https") client else null).use { peer ->
                        val output = peer.getOutputStream()
                        output.write("POST /echo?q=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX-Request: test\r\n".toByteArray())
                        output.write("X-Repeat: a\r\nX-Repeat: b\r\nTransfer-Encoding: chunked\r\nTrailer: X-Extra\r\n\r\n2\r\n".toByteArray())
                        output.write(byteArrayOf(0, -1))
                        output.write("\r\n1\r\n*\r\n0\r\nX-Extra: done\r\n\r\n".toByteArray())
                        val response = peer.getInputStream().bufferedReader().readText()
                        assertTrue(response, response.startsWith("HTTP/1.1 201 Created\r\n"))
                        assertTrue(response, response.contains("x-reply: test\r\n", ignoreCase = true))
                        assertTrue(response, response.contains("x-trailer: done\r\n", ignoreCase = true))
                        assertTrue(response, response.contains("x-repeat: a-b\r\n", ignoreCase = true))
                        assertTrue(response.contains("transfer-encoding: chunked\r\n", ignoreCase = true))
                        val prefix = "POST /echo?q=1 "
                        val expected = "${prefix.length.toString(16)}\r\n$prefix\r\n6\r\n00ff2a\r\n0\r\n\r\n"
                        assertEquals(expected, response.substringAfter("\r\n\r\n"))
                    }
                    session.stopServer()
                }
            }
        }
    }

    // 不显式发头时，第一次 write 也必须在 end 前将正文交给真实客户端。
    @Test
    fun firstWriteFlushes() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    """
                    (req, res) => {
                      res.write('first')
                      globalThis.finishResponse = () => res.end('last')
                    }
                    """.trimIndent(),
                )
                connect(port, null).use { peer ->
                    peer.soTimeout = 5000
                    peer.getOutputStream().write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".toByteArray())
                    val input = peer.getInputStream().bufferedReader()
                    val lines = generateSequence(input::readLine).takeWhile { it.isNotEmpty() }.toList()
                    assertTrue(lines.any { it.equals("transfer-encoding: chunked", ignoreCase = true) })
                    assertEquals("5", input.readLine())
                    assertEquals("first", input.readLine())
                    session.execute("finishResponse(); true")
                    val expected = "4\r\nlast\r\n0\r\n\r\n"
                    assertEquals(expected, input.readFrame(expected.length))
                }
                session.stopServer()
            }
        }
    }

    // 只有客户端已经读到提前发出的响应头后，脚本才能继续写入分块正文与尾部字段。
    @Test
    fun flushHeadersAndTrailers() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    """
                    async (req, res) => {
                      res.setHeader('Trailer', 'X-Count')
                      res.flushHeaders()
                      await new Promise(resolve => { globalThis.resumeBody = resolve })
                      res.write('abc')
                      res.addTrailers({ 'X-Count': '4' })
                      res.end('d')
                    }
                    """.trimIndent(),
                )
                connect(port, null).use { peer ->
                    peer.getOutputStream().write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".toByteArray())
                    val input = peer.getInputStream().bufferedReader()
                    assertEquals("HTTP/1.1 200 OK", input.readLine())
                    val headers = generateSequence { input.readLine()?.takeUnless { it.isEmpty() } }.toList()
                    assertTrue(headers.any { it.equals("transfer-encoding: chunked", ignoreCase = true) })
                    assertFalse(headers.any { it.startsWith("content-length:", ignoreCase = true) })
                    session.evaluate("resumeBody()")
                    val expected = "3\r\nabc\r\n1\r\nd\r\n0\r\nX-Count: 4\r\n\r\n"
                    assertEquals(expected, input.readFrame(expected.length))
                }
                session.stopServer()
            }
        }
    }

    // 一个获准的回环连接连续响应两个请求，按长度读取正文，空闲超时后由服务器发出 EOF。
    @Test
    fun httpConnectionReuseAndTimeout() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    "{ keepAliveTimeout: 750, keepAliveTimeoutBuffer: 250 }, (req, res) => res.end(req.url)",
                )
                try {
                    connect(port, null).use { peer ->
                        val input = peer.getInputStream().bufferedReader()
                        for (path in listOf("/first", "/second")) {
                            val request = "GET $path HTTP/1.1\r\nHost: localhost\r\n\r\n"
                            peer.getOutputStream().write(request.toByteArray())
                            assertEquals("HTTP/1.1 200 OK", input.readLine())
                            val headers = generateSequence(input::readLine).takeWhile { it.isNotEmpty() }.toList()
                            assertTrue(headers.any { it.equals("connection: keep-alive", ignoreCase = true) })
                            assertTrue(headers.any { it.equals("content-length: ${path.length}", ignoreCase = true) })
                            assertEquals(path, input.readFrame(path.length))
                        }
                        assertEquals(-1, input.read())
                    }
                } finally {
                    session.stopServer()
                }
            }
        }
    }

    // HTTP 头部和主体分开处理，HEAD 不返回正文且保留原始内容长度。
    @Test
    fun httpHeadAndLargeBodies() = runBlocking {
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0)))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "http",
                    """
                    { maxHeaderSize: 65536 }, async (req, res) => {
                      res.setHeader('X-Method', req.method)
                      if (req.url === '/length') res.setHeader('Content-Length', Buffer.byteLength('你好'))
                      if (req.method === 'POST') res.end(await require('stream/consumers').buffer(req))
                      else res.end('你好')
                    }
                    """.trimIndent(),
                )
                fun request(headers: String, body: String = ""): String = connect(port, null).use { socket ->
                    socket.getOutputStream().write((headers + "\r\nConnection: close\r\n\r\n" + body).toByteArray())
                    socket.getInputStream().bufferedReader().readText()
                }
                val head = request("HEAD / HTTP/1.1\r\nHost: localhost")
                assertTrue(head, head.startsWith("HTTP/1.1 200 "))
                assertFalse(head, head.contains("content-length:", ignoreCase = true))
                assertEquals("", head.substringAfter("\r\n\r\n"))
                val explicit = request("HEAD /length HTTP/1.1\r\nHost: localhost")
                assertTrue(explicit, explicit.contains("content-length: 6\r\n", ignoreCase = true))
                assertEquals("", explicit.substringAfter("\r\n\r\n"))
                val data = "x".repeat(1024 * 1024) + "!"
                val headers = "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${data.length}\r\nX-Long: " + "a".repeat(20000)
                val large = request(headers, data)
                assertTrue(large.startsWith("HTTP/1.1 200 "))
                assertTrue(data == large.substringAfter("\r\n\r\n"))
                val normal = request("GET / HTTP/1.1\r\nHost: localhost")
                assertTrue(normal, normal.contains("content-length: 6\r\n", ignoreCase = true))
                assertEquals("你好", normal.substringAfter("\r\n\r\n"))
                session.stopServer()
            }
        }
    }
}
