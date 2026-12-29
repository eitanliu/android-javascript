package android.jsruntime.net.websocket

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest
import java.util.Base64

private fun DataInputStream.readFrame(opcode: Int): ByteArray {
    check(readUnsignedByte() == (128 or opcode))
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

private fun handshake(input: DataInputStream, output: DataOutputStream) {
    val header = StringBuilder()
    while (!header.endsWith("\r\n\r\n")) {
        check(header.length < 16384)
        header.append(input.readUnsignedByte().toChar())
    }
    val lines = header.lines()
    check(lines.first() == "GET /echo HTTP/1.1")
    fun field(name: String) = lines.first { it.startsWith("$name:", ignoreCase = true) }.substringAfter(':').trim()
    check(field("Upgrade").equals("websocket", ignoreCase = true))
    check(field("Sec-WebSocket-Protocol") == "echo")
    val challenge = field("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    val accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest(challenge.toByteArray()))
    val response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: $accept\r\nSec-WebSocket-Protocol: echo\r\n\r\n"
    output.write(response.toByteArray())
}

// 每次只接收当前用例的一条本机连接，扩展模式保留大帧和连续消息的原有验证。
suspend fun <T> withWebSocketFixture(
    largeFrames: Boolean = false,
    run: suspend (String) -> T,
): T = coroutineScope {
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
        server.soTimeout = 5000
        val serving = async(Dispatchers.IO) {
            server.accept().use { peer ->
                peer.soTimeout = 5000
                val input = DataInputStream(peer.getInputStream())
                val output = DataOutputStream(peer.getOutputStream())
                handshake(input, output)
                val text = input.readFrame(1)
                val binary = input.readFrame(2)
                check(text.decodeToString() == "你好")
                check(binary.contentEquals(byteArrayOf(0, -1, 42)))
                output.write(byteArrayOf(0x81.toByte(), text.size.toByte()) + text)
                output.write(byteArrayOf(0x82.toByte(), binary.size.toByte()) + binary)
                if (largeFrames) {
                    val large = input.readFrame(2)
                    check(large.size == 4 * 1024 * 1024 + 1 && large.last().toInt() == 42)
                    output.writeByte(0x82)
                    output.writeByte(127)
                    output.writeLong(large.size.toLong())
                    output.write(large)
                    repeat(32) { output.write(byteArrayOf(0x81.toByte(), 1, 65)) }
                }
                val close = input.readFrame(8)
                check(close.contentEquals(byteArrayOf(3, -24) + "done".toByteArray()))
                output.write(byteArrayOf(0x88.toByte(), close.size.toByte()) + close)
            }
        }
        val result = run("ws://127.0.0.1:${server.localPort}")
        serving.await()
        result
    }
}
