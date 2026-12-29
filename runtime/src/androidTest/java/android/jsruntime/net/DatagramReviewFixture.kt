package android.jsruntime.net

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketException

// 组成员检查只绑定本机回环接口，不授予组播发包权限。普通收发仅授权本次夹具分配的临时端口。
suspend fun runDatagramReview(runtime: JavaScriptRuntime, test: JsonObject): JsonObject = coroutineScope {
    val id = test.getValue("id").jsonPrimitive.content
    val source = test.getValue("source").jsonPrimitive.content
    val address = "127.0.0.1"
    val local = InetAddress.getByName(address)
    val listeners = setOf(ListenEndpoint(0, address))
    if (id == "integration/dgram-membership") {
        val access = SocketAccess(
            datagramListeners = listeners,
            multicastGroups = setOf(InetAddress.getByName("239.255.42.17")),
        )
        return@coroutineScope runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
            Json.parseToJsonElement(session.execute(source)).jsonObject
        }
    }
    check(id == "integration/dgram-async" || id == "integration/dgram-sync")
    DatagramSocket(0, local).use { udp ->
        val port = udp.localPort
        udp.soTimeout = 5000
        val access = SocketAccess(
            endpoints = setOf(SocketEndpoint(address, port, Transport.UDP)),
            datagramListeners = listeners,
        )
        val peer = async(Dispatchers.IO) {
            try {
                for (expected in listOf(byteArrayOf(0, -1, 42), "ok".toByteArray())) {
                    val packet = DatagramPacket(ByteArray(expected.size + 1), expected.size + 1)
                    udp.receive(packet)
                    check(packet.address == local)
                    check(packet.data.copyOf(packet.length).contentEquals(expected))
                    udp.send(packet)
                }
            } catch (error: SocketException) {
                if (!udp.isClosed) throw error
            }
        }
        val result = runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
            val value = session.execute("const udpFixturePort = $port\n$source")
            Json.parseToJsonElement(value).jsonObject
        }
        if (result["status"]?.jsonPrimitive?.content == "pass") peer.await()
        result
    }
}
