package android.jsruntime.net

import android.content.Context
import android.jsruntime.net.SocketListeners.IncomingTls
import android.jsruntime.net.tls.TlsConnections
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.Closeable
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Socket
import javax.net.ssl.SSLSocket

/** 一个会话拥有一张连接表。脚本只能使用当前会话成功建立的连接。 */
class SessionSockets(
    private val access: SocketAccess,
    private val context: Context? = null,
    onTrace: (String) -> Unit = {},
) : AutoCloseable {
    private val connections = SocketRegistry()
    private val tls = TlsConnections(access, connections)
    private val listeners = SocketListeners(access, connections, onTrace)
    private val connector = SocketConnector(access, connections, tls, onTrace)

    /** 一次实际 TCP 尝试。建立 TCP 后的证书或握手错误不触发地址回退。 */
    class ConnectionAttempt(
        val address: InetAddress,
        val multiple: Boolean = false,
        val failure: Exception? = null,
        val timeout: Boolean = false,
        val family: Int = if (address is Inet4Address) 4 else 6,
    ) {
        var skipped = false
            private set

        /** 在拨号前跳过当前候选，不影响原始授权或其他候选。 */
        fun skip() {
            skipped = true
        }
    }

    suspend fun reserve(): JsonArray = withContext(Dispatchers.IO) {
        JsonArray(access.boundSockets.mapIndexed { index, endpoint ->
            // 正数由端口请求序号分配，预留使用独立的负数空间。
            val id = -1L - index
            val socket = BoundTcp.bind(endpoint)
            try {
                val details = socket.details(id)
                connections.register(id, socket)
                buildJsonObject {
                    put("host", endpoint.host)
                    put("requestedPort", endpoint.port)
                    put("socket", details)
                }
            } catch (error: Exception) {
                socket.close()
                throw error
            }
        })
    }

    private fun read(connection: Closeable): JsonElement {
        val bytes = ByteArray(65536)
        val count = when (connection) {
            is SessionDatagram -> return connection.readPacket(bytes)
            is Socket -> connection.getInputStream().read(bytes)
            is BoundTcp -> connection.read(bytes)
            else -> error("Unsupported socket")
        }
        if (count < 0) return JsonNull
        return JsonPrimitive(Base64.encodeToString(bytes, 0, count, Base64.NO_WRAP))
    }

    private fun write(connection: Closeable, data: String): JsonElement {
        val bytes = Base64.decode(data, Base64.DEFAULT)
        when (connection) {
            is DatagramSocket -> {
                connection.send(DatagramPacket(bytes, bytes.size, connection.remoteSocketAddress))
            }
            is Socket -> connection.getOutputStream().write(bytes)
            is BoundTcp -> connection.write(bytes)
            else -> error("Unsupported socket")
        }
        return JsonPrimitive(bytes.size)
    }

    private fun option(connection: Closeable, args: JsonArray): JsonElement {
        val value = args[3].jsonPrimitive
        val name = args[2].jsonPrimitive.content
        when (connection) {
            is BoundTcp -> connection.option(name, value)
            is SessionDatagram -> return connection.option(name, value)
            else -> when (name) {
                "noDelay" -> (connection as Socket).tcpNoDelay = value.boolean
                "keepAlive" -> (connection as Socket).keepAlive = value.boolean
                "trace" -> tls.trace(connection as SSLSocket, value.boolean)
                "disableRenegotiation" -> tls.disableRenegotiation(connection as SSLSocket)
                "trafficClass" -> (connection as Socket).trafficClass = value.int
                else -> error("ENOTSUP")
            }
        }
        return JsonNull
    }

    suspend fun perform(callId: Long, args: JsonArray) = perform(callId, args, null)

    /** 连接尝试按实际顺序回报，拨号前可跳过本次地址，回调失败或取消时停止后续尝试。 */
    suspend fun perform(
        callId: Long,
        args: JsonArray,
        attempt: (suspend (ConnectionAttempt) -> Unit)?,
    ): JsonElement = withContext(Dispatchers.IO) {
        val method = args[0].jsonPrimitive.content
        when (method) {
            "lookup" -> access.lookup(args[1].jsonPrimitive.content, args[2].jsonPrimitive.int)
            "record" -> access.queryRecord(
                args[1].jsonPrimitive.content,
                args[2].jsonPrimitive.int,
                context,
                args.getOrNull(3)?.jsonPrimitive?.contentOrNull,
                args.getOrNull(4)?.jsonPrimitive?.contentOrNull,
                args.getOrNull(5)?.jsonPrimitive?.long ?: 2000L,
            )
            "reverse" -> access.reverseLookup(args[1].jsonPrimitive.content)
            "listen" -> listeners.listen(callId, args)
            "bindDatagram" -> SessionDatagram.bind(access, connections, callId, args)
            "connect" -> {
                val endpoint = SocketEndpoint(
                    args[1].jsonPrimitive.content,
                    args[2].jsonPrimitive.int,
                    Transport.valueOf(args[3].jsonPrimitive.content),
                )
                connector.connect(
                    callId,
                    endpoint,
                    args[4].jsonPrimitive.int,
                    args.getOrNull(5)?.jsonPrimitive?.int ?: 0,
                    args.getOrNull(6) as? JsonObject,
                    args.getOrNull(7)?.jsonPrimitive?.contentOrNull,
                    args.getOrNull(8) as? JsonArray,
                    args.getOrNull(9) as? JsonArray,
                    attempt,
                )
            }
            "close" -> {
                val connection = connections.remove(args[1].jsonPrimitive.long)
                if (connection is SSLSocket) tls.sessions.release(connection, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull == true)
                connection?.close()
                JsonNull
            }
            "reset" -> {
                val connection = connections.removeForReset(args[1].jsonPrimitive.long)
                if (connection is SSLSocket) tls.sessions.release(connection, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull == true)
                when (connection) {
                    is Socket -> connection.use { it.setSoLinger(true, 0) }
                    is BoundTcp -> connection.reset()
                }
                JsonNull
            }
            else -> {
                val connection = connections.get(args[1].jsonPrimitive.long)
                when (method) {
                    "membership" -> {
                        (connection as SessionDatagram).membership(args)
                        JsonNull
                    }
                    "adopt" -> {
                        val socket = connection as BoundTcp
                        socket.listen(args[2].jsonPrimitive.int)
                        socket.details(args[1].jsonPrimitive.long)
                    }
                    "connectBound" -> connector.connectBound(connection as BoundTcp, args, attempt)
                    "accept" -> listeners.accept(callId, connection)
                    "clientHello" -> (connection as IncomingTls).socket.clientHello()
                    "handshake" -> tls.handshake(
                        args[1].jsonPrimitive.long,
                        connection as IncomingTls,
                        args.getOrNull(2) as? JsonObject,
                    )
                    "exportKeyingMaterial" -> tls.exportKeyingMaterial(connection, args)
                    "renegotiate" -> tls.renegotiate(connection as SSLSocket, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull)
                    "read" -> {
                        val data = read(connection)
                        val tickets = if (connection is SSLSocket) tls.sessions.readCompleted(connection) else null
                        if (tickets.isNullOrEmpty()) data else buildJsonObject {
                            put("data", data)
                            put("tickets", tickets)
                        }
                    }
                    "sessionTickets" -> tls.sessions.tickets(connection as SSLSocket)
                    "connectDatagram" -> (connection as SessionDatagram).connectPeer(args)
                    "disconnectDatagram" -> {
                        (connection as SessionDatagram).disconnectPeer()
                        JsonNull
                    }
                    "sendDatagram" -> (connection as SessionDatagram).sendDatagram(args)
                    "write" -> write(connection, args[2].jsonPrimitive.content)
                    "option" -> option(connection, args)
                    "end" -> {
                        if (connection is BoundTcp) connection.end() else (connection as Socket).shutdownOutput()
                        JsonNull
                    }
                    else -> error("Unsupported socket operation")
                }
            }
        }
    }

    override fun close() {
        val active = connections.detachAll()
        tls.close()
        // 中断阻塞读取并避免在 UI 线程关闭 TLS 连接。
        for (connection in active) {
            Dispatchers.IO.asExecutor().execute {
                try {
                    connection.close()
                } catch (_: IOException) {
                    // 对端可能已经断开连接。
                }
            }
        }
    }
}
