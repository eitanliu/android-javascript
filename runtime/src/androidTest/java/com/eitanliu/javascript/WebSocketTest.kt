package com.eitanliu.javascript

import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest

class WebSocketTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun DataInputStream.readFrame(opcode: Int): ByteArray {
        assertEquals(128 or opcode, readUnsignedByte())
        val frame = readUnsignedByte()
        check(frame and 128 != 0)
        val length = when (val count = frame and 127) {
            126 -> readUnsignedShort()
            127 -> Math.toIntExact(readLong())
            else -> count
        }
        val mask = ByteArray(4).also { readFully(it) }
        val data = ByteArray(length)
        readFully(data)
        for (index in data.indices) {
            data[index] = (data[index].toInt() xor mask[index % 4].toInt()).toByte()
        }
        return data
    }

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
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 5000
            val origin = "ws://127.0.0.1:${server.localPort}"
            val serving = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    val input = DataInputStream(peer.getInputStream())
                    val output = DataOutputStream(peer.getOutputStream())
                    val header = StringBuilder()
                    while (!header.endsWith("\r\n\r\n")) {
                        check(header.length < 16384)
                        header.append(input.readUnsignedByte().toChar())
                    }
                    val key = header.lines().first { it.startsWith("Sec-WebSocket-Key:", ignoreCase = true) }
                        .substringAfter(':').trim()
                    val challenge = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
                    val accept = Base64.encodeToString(MessageDigest.getInstance("SHA-1").digest(challenge.toByteArray()), Base64.NO_WRAP)
                    val response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                        "Sec-WebSocket-Accept: $accept\r\nSec-WebSocket-Protocol: echo\r\n\r\n"
                    output.write(response.toByteArray())
                    val text = input.readFrame(1)
                    val binary = input.readFrame(2)
                    assertEquals("你好", text.decodeToString())
                    assertArrayEquals(byteArrayOf(0, -1, 42), binary)
                    output.write(byteArrayOf(0x81.toByte(), text.size.toByte()) + text)
                    output.write(byteArrayOf(0x82.toByte(), binary.size.toByte()) + binary)
                    val large = input.readFrame(2)
                    assertEquals(4 * 1024 * 1024 + 1, large.size)
                    assertEquals(42, large.last().toInt())
                    output.writeByte(0x82)
                    output.writeByte(127)
                    output.writeLong(large.size.toLong())
                    output.write(large)
                    repeat(32) { output.write(byteArrayOf(0x81.toByte(), 1, 65)) }
                    val close = input.readFrame(8)
                    output.write(byteArrayOf(0x88.toByte(), close.size.toByte()) + close)
                }
            }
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
            serving.await()
        }
    }
}
