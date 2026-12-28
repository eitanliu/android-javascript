package android.jsruntime.net.websocket

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.http.NetworkAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class WebSocketTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 仅授予 HTTP 来源时不能建立 WebSocket，未授权请求进入异常关闭状态。
    @Test
    fun independentOriginPermission() = runBlocking {
        val options = SessionOptions(networkAccess = NetworkAccess(setOf("http://localhost")))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                assertEquals(
                    """["error",1006,3]""",
                    session.execute(
                        """
                        new Promise(resolve => {
                          const socket = new WebSocket('ws://localhost')
                          const events = []
                          socket.onerror = event => events.push(event.type)
                          socket.onclose = event => resolve([...events, event.code, socket.readyState])
                        })
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    // 使用回环服务按标准帧检查协议协商、文本、二进制、关闭码和客户端发送顺序。
    @Test
    fun roundTrip() = runBlocking {
        withWebSocketFixture(largeFrames = true) { origin ->
            val options = SessionOptions(webSocketAccess = WebSocketAccess(setOf(origin)))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        new Promise((resolve, reject) => {
                          const socket = new (require('http').WebSocket)('$origin/echo', 'echo')
                          socket.binaryType = 'arraybuffer'
                          const messages = []
                          let count = 0
                          socket.addEventListener('open', () => {
                            socket.send('你好')
                            socket.send(new Uint8Array([0,255,42]))
                            const data = new Uint8Array(4 * 1024 * 1024 + 1)
                            data[data.length - 1] = 42
                            socket.send(data)
                          })
                          socket.onmessage = event => {
                            if (event.data === 'A') count++
                            else if (typeof event.data === 'string') messages.push(event.data)
                            else {
                              const bytes = new Uint8Array(event.data)
                              messages.push(bytes.length === 3 ? Array.from(bytes) : [bytes.length, bytes.at(-1)])
                            }
                            if (count === 32) socket.close(1000, 'done')
                          }
                          socket.onerror = () => reject(Error('WebSocket error'))
                          socket.onclose = event => resolve([socket.protocol, ...messages, event.code, event.reason])
                        })
                        """.trimIndent(),
                    )
                    assertEquals("""["echo","你好",[0,255,42],[4194305,42],1000,"done"]""", result)
                }
            }
        }
    }
}
