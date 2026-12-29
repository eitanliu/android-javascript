package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket

val httpUpgradeModes = listOf("direct", "agent", "ignored", "connect", "connect-refused", "connect-ignored")

// 普通仪器测试和双端对照使用同一个本机服务，每个模式独享一个临时端口和会话。
suspend fun runHttpUpgradeLoopback(runtime: JavaScriptRuntime, mode: String?, source: String): String = coroutineScope {
    require(mode == null || mode in httpUpgradeModes)
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
        server.soTimeout = 10000
        val port = server.localPort
        val options = SessionOptions(
            networkAccess = NetworkAccess(setOf("http://127.0.0.1:$port")),
            socketAccess = SocketAccess(setOf(SocketEndpoint("127.0.0.1", port, Transport.TCP))),
            timeoutMillis = 15000,
        )
        runtime.openSession(options).use { session ->
            val peer = mode?.let { async(Dispatchers.IO) { serveSwitch(server, it) } }
            val result = session.execute("const httpUpgradePort = $port\n$source")
            peer?.await()
            result
        }
    }
}

private fun serveSwitch(server: ServerSocket, mode: String) {
    val port = server.localPort
    server.accept().use { connection ->
        connection.soTimeout = 10000
        val input = connection.getInputStream().bufferedReader(Charsets.US_ASCII)
        val output = connection.getOutputStream()
        val connect = mode.startsWith("connect")
        val target = if (connect) "CONNECT 127.0.0.1:$port" else "GET /switch"
        assertEquals("$target HTTP/1.1", input.readLine())
        val headers = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }.toList()
        if (!connect) assertTrue(headers.any { it.equals("upgrade: example", ignoreCase = true) })
        // CONNECT 只验证当前本机连接的响应处理，不连接另一端点或转发数据。
        val head = when {
            mode == "connect-refused" -> "HTTP/1.1 403 Forbidden\r\nContent-Length: 4\r\n\r\n"
            connect -> "HTTP/1.1 200 OK\r\nX-Local: same\r\n\r\n"
            else -> "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: example\r\n\r\n"
        }
        val greeting = when (mode) {
            "direct", "connect", "connect-refused" -> byteArrayOf(0, -1, 42, 10)
            else -> byteArrayOf()
        }
        output.write(head.toByteArray(Charsets.US_ASCII) + greeting)
        output.flush()
        if (mode.endsWith("ignored")) {
            assertEquals(-1, input.read())
        } else {
            assertEquals("ping", input.readLine())
            output.write("pong".toByteArray(Charsets.US_ASCII))
            output.flush()
        }
    }
}

class HttpUpgradeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 101 和 CONNECT 响应都交还原套接字。请求关闭后继续发送数据，无监听则直接释放。
    @Test
    fun switchProtocolAndReleaseUnclaimedSocket() = runBlocking(Dispatchers.IO) {
        val source = context.assets.open("system-only/http-upgrade.js").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            for (mode in httpUpgradeModes) {
                val script = "$source\nawait exchangeHttpUpgrade(require, httpUpgradePort, '$mode')\nreturn 'ok'"
                assertEquals("ok", runHttpUpgradeLoopback(runtime, mode, script))
            }
            assertEquals("EACCES:0", runHttpUpgradeLoopback(runtime, null, unmatchedConnection))
        }
    }

    // 交付前的移除回调可能抛错、取消请求或移除接收方。超时由请求监听器主动取消。
    @Test
    fun releaseUntransferredSocket() = runBlocking(Dispatchers.IO) {
        val source = context.assets.open("system-only/http-upgrade-cancel.js").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            for (action in listOf("throw", "abort", "signal", "unlisten", "timeout", "opening")) {
                val mode = when (action) {
                    "timeout", "opening" -> null
                    "abort", "unlisten" -> "connect-ignored"
                    else -> "ignored"
                }
                val script = "const action = '$action'\n$source"
                assertEquals(action, "ok", runHttpUpgradeLoopback(runtime, mode, script))
            }
        }
    }

    // 即使 URL 和端口均已授权，目标无法核验的普通双工流也不能收到 HTTP 请求字节。
    private val unmatchedConnection = """
        const { Duplex } = require('node:stream')
        const { once } = require('node:events')
        let writes = 0
        const wire = new Duplex({
          read() {},
          write(chunk, encoding, done) {
            writes++
            done()
          },
        })
        const request = require('node:http').request({
          host: '127.0.0.1', port: httpUpgradePort, path: '/switch',
          headers: { Connection: 'Upgrade', Upgrade: 'example' },
          createConnection: () => wire,
        })
        const failure = once(request, 'error')
        request.end()
        const [error] = await failure
        return error.code + ':' + writes
    """.trimIndent()
}
