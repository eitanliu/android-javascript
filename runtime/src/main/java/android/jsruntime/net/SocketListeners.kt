package android.jsruntime.net

import android.jsruntime.net.tls.TlsTransport
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.Closeable
import java.net.InetSocketAddress
import java.net.ServerSocket

/** 只绑定已授权的本机端点。入站 TLS 连接先登记原始传输，收到握手配置后再升级。 */
class SocketListeners(
    private val access: SocketAccess,
    private val connections: SocketRegistry,
    private val onTrace: (String) -> Unit,
) {
    class IncomingTls(val socket: TlsTransport, val endpoint: ListenEndpoint) : Closeable {
        override fun close() = socket.close()
    }

    private inner class SecureListener(val endpoint: ListenEndpoint) : ServerSocket() {
        override fun accept(): TlsTransport {
            val peer = TlsTransport(client = false, log = onTrace)
            try {
                implAccept(peer)
                return peer
            } catch (failure: Throwable) {
                peer.close()
                throw failure
            }
        }
    }

    fun listen(id: Long, args: JsonArray): JsonElement {
        val endpoint = access.listener(
            args[1].jsonPrimitive.content,
            args[2].jsonPrimitive.int,
            args[3].jsonPrimitive.content == "TLS",
        )
        val address = endpoint.address
        val renewable = endpoint.tlsContextFactory != null
        if (args.getOrNull(5)?.jsonPrimitive?.booleanOrNull == true && !renewable) error("ERR_TLS_TICKET_KEYS_UNSUPPORTED")
        val server = if (endpoint.secure) SecureListener(endpoint) else ServerSocket()
        try {
            connections.register(id, server)
            server.reuseAddress = true
            server.bind(InetSocketAddress(address, endpoint.port), args[4].jsonPrimitive.int)
            return buildJsonObject {
                put("id", id)
                put("address", address.socketAddressText)
                put("port", server.localPort)
                if (endpoint.secure) put("renewable", renewable)
                put("family", "IPv${address.family}")
            }
        } catch (error: Throwable) {
            connections.remove(id)
            server.close()
            throw error
        }
    }

    fun accept(id: Long, listener: Closeable): JsonElement {
        if (listener is BoundTcp) {
            val peer = listener.accept()
            try {
                val details = peer.details(id)
                connections.register(id, peer)
                return details
            } catch (failure: Exception) {
                peer.close()
                throw failure
            }
        }
        val server = listener as ServerSocket
        val socket = server.accept()
        try {
            val connection = if (server is SecureListener) IncomingTls(socket as TlsTransport, server.endpoint) else socket
            connections.register(id, connection)
            return buildJsonObject {
                put("id", id)
                put("address", socket.inetAddress.socketAddressText)
                put("port", socket.port)
                put("family", "IPv${socket.inetAddress.family}")
                put("localAddress", socket.localAddress.socketAddressText)
                put("localPort", socket.localPort)
            }
        } catch (error: Throwable) {
            connections.remove(id)
            socket.close()
            throw error
        }
    }
}
