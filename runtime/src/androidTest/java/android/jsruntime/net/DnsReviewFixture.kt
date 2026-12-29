package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.system.ErrnoException
import android.system.OsConstants
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.SocketException

// 仅端口配对阶段的 EADDRINUSE 需要重新分配。其他绑定错误和测试本身的异常均交给调用者。
suspend fun <T> withDnsPair(
    local: InetAddress,
    bindUdp: (DatagramSocket, ServerSocket) -> Unit = { socket, server -> socket.bind(server.localSocketAddress) },
    execute: suspend (ServerSocket, DatagramSocket) -> T,
): T {
    while (true) {
        currentCoroutineContext().ensureActive()
        ServerSocket().use candidate@ { server ->
            DatagramSocket(null).use { socket ->
                try {
                    server.bind(InetSocketAddress(local, 0), 1)
                    bindUdp(socket, server)
                } catch (error: SocketException) {
                    val errno = generateSequence<Throwable>(error) { it.cause }.filterIsInstance<ErrnoException>().firstOrNull()
                    val busy = if (errno != null) errno.errno == OsConstants.EADDRINUSE
                    else Regex("""\bEADDRINUSE\b""").containsMatchIn(error.message.orEmpty())
                    if (busy) return@candidate
                    throw error
                }
                return execute(server, socket)
            }
        }
    }
}

// 只有固定的问题名称和记录类型能找到应答。夹具不查询系统 DNS，不给脚本通用文件或网络权限。
suspend fun runDnsReview(runtime: JavaScriptRuntime, test: JsonObject, directory: File): JsonObject = coroutineScope {
    val id = test.getValue("id").jsonPrimitive.content
    check(Regex("integration/dns-(callback|namespace|promises)-(default|resolver|cancel)").matches(id))
    val cancel = id.endsWith("-cancel")
    val local = InetAddress.getByName("127.0.0.1")
    withDnsPair(local) { server, udp ->
        val port = server.localPort
        server.soTimeout = 5000
        udp.soTimeout = 5000
        val resolver = DnsServer(local, port, local)
        val access = SocketAccess(
            lookups = setOf("review.test", "cancel.test", "42.0.0.127.in-addr.arpa"),
            dnsServers = mapOf(resolver.name to resolver),
            dnsRoutes = mapOf(DnsRoute("127.0.0.1", resolver.name) to resolver),
        )
        val peer = async(Dispatchers.IO) {
            try {
                serveDnsAnswers(udp, server, directory, if (cancel) 1 else 15)
            } catch (error: SocketException) {
                if (!udp.isClosed) throw error
            }
        }
        val source = test.getValue("source").jsonPrimitive.content
        val result = runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
            val value = session.execute("const dnsFixturePort = $port\n$source")
            Json.parseToJsonElement(value).jsonObject
        }
        if (result["status"]?.jsonPrimitive?.content == "pass") peer.await()
        result
    }
}

private fun serveDnsAnswers(udp: DatagramSocket, server: ServerSocket, directory: File, expected: Int) {
    var delivered = 0
    while (delivered < expected) {
        val packet = DatagramPacket(ByteArray(512), 512)
        udp.receive(packet)
        check(packet.address == udp.localAddress)
        val question = packet.data.copyOf(packet.length)
        val key = question.copyOfRange(12, question.size).toHexString()
        val answer = directory.resolve("answers/$key.bin").readBytes()
        // 取消请求不作答，取消后仍需收到普通 A 查询并成功返回。
        if (answer[6].toInt() == 0 && answer[7].toInt() == 0) continue
        question.copyInto(answer, endIndex = 2)
        val mx = question[question.size - 3].toInt() == 15
        val reply = if (mx) {
            answer.copyOf(question.size).apply {
                this[2] = (this[2].toInt() or 2).toByte()
                this[7] = 0
            }
        } else answer
        udp.send(DatagramPacket(reply, reply.size, packet.socketAddress))
        // MX 只在同一端口重新收到相同 TCP 问题后交付完整记录。
        if (mx) {
            server.accept().use { peer ->
                peer.soTimeout = 5000
                check(peer.inetAddress == udp.localAddress)
                val input = DataInputStream(peer.getInputStream())
                val request = ByteArray(input.readUnsignedShort()).also(input::readFully)
                check(request.contentEquals(question))
                DataOutputStream(peer.getOutputStream()).apply {
                    writeShort(answer.size)
                    write(answer)
                    flush()
                }
            }
        }
        delivered++
    }
}
