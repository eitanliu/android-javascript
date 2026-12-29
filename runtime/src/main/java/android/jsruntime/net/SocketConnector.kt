package android.jsruntime.net

import android.jsruntime.net.SessionSockets.ConnectionAttempt
import android.jsruntime.net.tls.TlsConnections
import android.jsruntime.net.tls.TlsTransport
import android.security.NetworkSecurityPolicy
import android.system.ErrnoException
import android.system.OsConstants
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import javax.net.ssl.SSLSocket

/** 只在已授权的地址之间尝试 TCP 连接。证书和握手错误直接交还调用方，不再尝试下一个地址。 */
class SocketConnector(
    private val access: SocketAccess,
    private val connections: SocketRegistry,
    private val tls: TlsConnections,
    private val onTrace: (String) -> Unit,
) {
    private class ConnectFailure(val error: IOException) : IOException(error)
    private data class Candidate(val address: InetAddress, val family: Int)

    private fun destinations(
        endpoint: SocketEndpoint,
        family: Int,
        serverName: String,
        candidates: JsonArray?,
    ): List<InetAddress> {
        if (candidates == null) return resolveAddresses(endpoint.host, family)
        require(candidates.isNotEmpty() && endpoint.transport != Transport.UDP) { "EINVAL" }
        return candidates.map {
            val address = requireNotNull(numericAddress(it.jsonPrimitive.content)) { "EINVAL" }
            access.checkDestination(endpoint, address, serverName)
            address
        }
    }

    suspend fun connect(
        id: Long,
        endpoint: SocketEndpoint,
        family: Int,
        timeout: Int,
        settings: JsonObject?,
        serverName: String?,
        candidates: JsonArray?,
        declaredFamilies: JsonArray?,
        attempt: (suspend (ConnectionAttempt) -> Unit)?,
    ): JsonElement {
        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
        val (host, _, transport) = endpoint
        val tlsHost = if (transport == Transport.TLS) access.serverName(endpoint, serverName) else host
        if (transport != Transport.TLS) {
            check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)) { "Cleartext denied" }
        }
        val resolved = destinations(endpoint, family, tlsHost, candidates)
        if (transport == Transport.UDP) {
            return connectAddress(id, endpoint, resolved.first(), 0, settings, tlsHost)
        }
        if (declaredFamilies != null) require(candidates != null && declaredFamilies.size == resolved.size)
        val entries = resolved.mapIndexed { index, address ->
            val declared = declaredFamilies?.get(index)?.jsonPrimitive?.int ?: address.family
            require(declared == 4 || declared == 6)
            Candidate(address, declared)
        }
        // 以解析器首条结果的地址族为先，去重后交替尝试，不改变已授权主机、端口和证书名称。
        val addresses = if (timeout > 0 && family == 0) {
            val first = entries.first().family
            val (preferred, alternate) = entries.distinct().partition { it.family == first }
            buildList {
                for (index in 0 until maxOf(preferred.size, alternate.size)) {
                    preferred.getOrNull(index)?.let(::add)
                    alternate.getOrNull(index)?.let(::add)
                }
            }
        } else listOf(entries.first())
        val multiple = addresses.size > 1
        for ((index, entry) in addresses.withIndex()) {
            val address = entry.address
            val last = index == addresses.lastIndex
            val candidate = ConnectionAttempt(address, multiple, family = entry.family)
            attempt?.invoke(candidate)
            if (candidate.skipped) continue
            // 自定义解析器报告了合法族号，但和数字地址不符。保留本轮顺序及参数，不能改用另一个地址族拨号。
            if (entry.family != address.family) {
                val failure = ErrnoException("connect", OsConstants.EINVAL)
                attempt?.invoke(ConnectionAttempt(address, multiple, failure, family = entry.family))
                if (last) throw failure
                continue
            }
            try {
                return connectAddress(id, endpoint, address, if (last) 0 else timeout.coerceAtLeast(10), settings, tlsHost)
            } catch (failure: ConnectFailure) {
                currentCoroutineContext().ensureActive()
                val timedOut = !last && failure.error is SocketTimeoutException
                attempt?.invoke(ConnectionAttempt(address, multiple, failure.error, timedOut))
                if (last) throw failure.error
            }
        }
        error("ERR_IP_BLOCKED")
    }

    private suspend fun connectAddress(
        id: Long,
        endpoint: SocketEndpoint,
        address: InetAddress,
        timeout: Int,
        settings: JsonObject?,
        tlsHost: String,
    ): JsonElement {
        val (_, port, transport) = endpoint
        val peer = InetSocketAddress(address, port)
        val socket = when (transport) {
            Transport.UDP -> SessionDatagram(access)
            Transport.TLS -> TlsTransport(log = onTrace)
            Transport.TCP -> Socket()
        }
        try {
            connections.register(id, socket)
            currentCoroutineContext().ensureActive()
            val local: InetSocketAddress
            var encrypted: SSLSocket? = null
            if (socket is DatagramSocket) {
                socket.connect(peer)
                local = socket.localSocketAddress as InetSocketAddress
            } else {
                socket as Socket
                try {
                    socket.connect(peer, timeout)
                } catch (failure: IOException) {
                    throw ConnectFailure(failure)
                }
                local = socket.localSocketAddress as InetSocketAddress
                if (transport == Transport.TLS) {
                    encrypted = tls.connect(id, endpoint, tlsHost, socket as TlsTransport, settings)
                }
            }
            return buildJsonObject {
                put("id", id)
                put("address", address.socketAddressText)
                put("port", port)
                put("family", "IPv${address.family}")
                put("localAddress", local.address.socketAddressText)
                put("localPort", local.port)
                if (socket is DatagramSocket) {
                    put("recvBufferSize", socket.receiveBufferSize)
                    put("sendBufferSize", socket.sendBufferSize)
                }
                encrypted?.let { put("tls", tls.details(it)) }
            }
        } catch (error: Throwable) {
            val registered = connections.remove(id)
            if (registered is SSLSocket) tls.sessions.release(registered, retained = false)
            socket.close()
            throw error
        }
    }

    suspend fun connectBound(
        socket: BoundTcp,
        args: JsonArray,
        attempt: (suspend (ConnectionAttempt) -> Unit)?,
    ): JsonElement {
        val host = args[2].jsonPrimitive.content
        val port = args[3].jsonPrimitive.int
        val endpoint = SocketEndpoint(host, port, Transport.TCP)
        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
        check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)) { "Cleartext denied" }
        val addresses = destinations(endpoint, args[4].jsonPrimitive.int, host, args.getOrNull(5) as? JsonArray)
        val local = socket.details(args[1].jsonPrimitive.long).getValue("family").jsonPrimitive.content
        val target = addresses.firstOrNull { "IPv${it.family}" == local } ?: error("EAFNOSUPPORT")
        val candidate = ConnectionAttempt(target)
        attempt?.invoke(candidate)
        if (candidate.skipped) error("ERR_IP_BLOCKED")
        try {
            socket.connect(listOf(target), port)
        } catch (failure: ErrnoException) {
            attempt?.invoke(ConnectionAttempt(target, failure = failure))
            throw failure
        }
        return socket.details(args[1].jsonPrimitive.long)
    }
}
