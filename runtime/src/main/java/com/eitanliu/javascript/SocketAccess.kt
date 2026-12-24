package com.eitanliu.javascript

import android.content.Context
import android.net.ssl.SSLSockets
import android.os.Build
import android.os.ParcelFileDescriptor
import android.security.NetworkSecurityPolicy
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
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
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.WeakHashMap
import javax.net.ssl.ExtendedSSLSession
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

enum class Transport {
    TCP,
    TLS,
    UDP,
}

data class SocketEndpoint(val host: String, val port: Int, val transport: Transport) {
    init {
        require(host.isNotBlank() && port in 1..65535)
    }
}

/** 仅允许回环地址。端口 0 只授权系统分配临时端口。提供服务端证书上下文时只接受 TLS。 */
data class ListenEndpoint(
    val port: Int,
    val host: String = "127.0.0.1",
    val tlsContext: SSLContext? = null,
) {
    init {
        require(host == "127.0.0.1" || host == "::1")
        require(port in 0..65535)
    }
}

/**
 * 出站、独立域名查询和回环监听分别授权。出站 TLS 默认使用系统信任链。
 * dnsServers 按规范化的 IP 或 IP 与端口映射到宿主解析器。脚本不能自行增加地址或绕过域名授权。
 * dnsRoutes 仅在脚本选择来源 IP 时使用。未授权的来源与服务器组合会被拒绝。
 * boundSockets 为每个会话预留指定的明文回环 TCP 地址，失败时会话初始化失败。未领取的端口随会话关闭。
 * multicastGroups 仅授权已绑定 IPv4 回环套接字在回环接口管理列出的组。不授予组播发送或外部网卡权限。
 * tlsServerNames 按已授权的 TLS 端点列出附加 SNI 名称。最终主机名校验使用选定的名称。
 * API 31 起，已握手的系统 TLS 套接字可导出本连接的应用协议数据。只返回本连接实际收到的公开握手字段。
 * 自定义 tlsContext 与脚本客户端证书同时使用时，tlsTrustManager 应传入该上下文原有的信任管理器。
 */
class SocketAccess(
    endpoints: Set<SocketEndpoint> = emptySet(),
    lookups: Set<String> = emptySet(),
    val tlsContext: SSLContext = SSLContext.getDefault(),
    listeners: Set<ListenEndpoint> = emptySet(),
    val records: DnsRecords? = null,
    datagramListeners: Set<ListenEndpoint> = emptySet(),
    dnsServers: Map<String, DnsRecords> = emptyMap(),
    boundSockets: List<ListenEndpoint> = emptyList(),
    dnsRoutes: Map<DnsRoute, DnsRecords> = emptyMap(),
    multicastGroups: Set<Inet4Address> = emptySet(),
    tlsServerNames: Map<SocketEndpoint, Set<String>> = emptyMap(),
    val tlsTrustManager: X509TrustManager? = null,
) {
    private val groups = multicastGroups.associateBy { address ->
        require(address.isMulticastAddress) { "Expected a multicast address" }
        address.hostAddress
    }
    fun multicastGroup(name: String) = groups[name] ?: throw SecurityException("Multicast group denied")
    val dnsServers = dnsServers.toMap()
    val dnsRoutes = dnsRoutes.toMap()
    val boundSockets = boundSockets.toList().also { entries ->
        require(entries.none { it.tlsContext != null }) { "Expected loopback TCP reservations" }
    }
    private val allowed = endpoints.map { it.copy(host = it.host.lowercase()) }.toSet()
    private val sni = tlsServerNames.entries.associate { (endpoint, names) ->
        require(endpoint.transport == Transport.TLS && allows(endpoint)) { "SNI requires an authorized TLS endpoint" }
        endpoint.copy(host = endpoint.host.lowercase()) to names.map { SNIHostName(it).asciiName.lowercase() }.toSet()
    }
    private val names = lookups.map { it.lowercase() }.toSet()
    private val bindings = listeners.toSet()
    private val datagrams = datagramListeners.toSet().also { entries ->
        require(entries.none { it.tlsContext != null }) { "UDP listeners cannot use a TLS context" }
    }

    fun allows(endpoint: SocketEndpoint): Boolean = endpoint.copy(host = endpoint.host.lowercase()) in allowed

    fun serverName(endpoint: SocketEndpoint, value: String?): String {
        if (value.isNullOrEmpty() || value.equals(endpoint.host, ignoreCase = true)) return endpoint.host
        val names = sni[endpoint.copy(host = endpoint.host.lowercase())]
        if (names == null || value.lowercase() !in names) throw SecurityException("TLS server name denied")
        return value
    }

    fun allowsLookup(host: String): Boolean = host.isNotBlank() && host.lowercase() in names

    fun listener(host: String, port: Int, secure: Boolean): ListenEndpoint =
        bindings.singleOrNull { it.host == host && it.port == port && (it.tlsContext != null) == secure }
            ?: throw SecurityException("Listener endpoint denied")

    fun datagramListener(host: String, port: Int): ListenEndpoint =
        datagrams.singleOrNull { it.host == host && it.port == port }
            ?: throw SecurityException("UDP listener denied")
}

/** 一个会话拥有一张连接表。脚本只能使用当前会话成功建立的连接。 */
class SessionSockets(
    private val access: SocketAccess,
    private val context: Context? = null,
    private val onTrace: (String) -> Unit = {},
) : AutoCloseable {
    private val connections = mutableMapOf<Long, Closeable>()
    private val policies = WeakHashMap<SSLSocket, TlsPolicy>()
    private val transports = WeakHashMap<SSLSocket, TlsTransport>()
    private val sessionIds = linkedSetOf<String>()
    private var closed = false

    suspend fun reserve(): JsonArray = withContext(Dispatchers.IO) {
        JsonArray(access.boundSockets.mapIndexed { index, endpoint ->
            // 正数由端口请求序号分配，预留使用独立的负数空间。
            val id = -1L - index
            val socket = BoundTcp.bind(endpoint)
            try {
                val details = socket.details(id)
                register(id, socket)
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

    private fun register(id: Long, connection: Closeable) {
        synchronized(connections) {
            check(!closed && id !in connections) { "Socket unavailable" }
            connections[id] = connection
        }
    }

    private class IncomingTls(val socket: TlsTransport, val context: SSLContext) : Closeable {
        override fun close() = socket.close()
    }

    private inner class SecureListener(val ssl: SSLContext) : ServerSocket() {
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

    private fun listen(id: Long, args: JsonArray): JsonElement {
        val endpoint = access.listener(
            args[1].jsonPrimitive.content,
            args[2].jsonPrimitive.int,
            args[3].jsonPrimitive.content == "TLS",
        )
        val address = InetAddress.getByName(endpoint.host)
        val server = endpoint.tlsContext?.let { SecureListener(it) } ?: ServerSocket()
        try {
            register(id, server)
            server.reuseAddress = true
            server.bind(InetSocketAddress(address, endpoint.port), args[4].jsonPrimitive.int)
            return buildJsonObject {
                put("id", id)
                put("address", endpoint.host)
                put("port", server.localPort)
                put("family", "IPv${address.family}")
            }
        } catch (error: Throwable) {
            synchronized(connections) { connections.remove(id) }
            server.close()
            throw error
        }
    }

    private fun accept(id: Long, listener: Closeable): JsonElement {
        if (listener is BoundTcp) {
            val peer = listener.accept()
            try {
                val details = peer.details(id)
                register(id, peer)
                return details
            } catch (failure: Exception) {
                peer.close()
                throw failure
            }
        }
        val server = listener as ServerSocket
        val socket = server.accept()
        try {
            check(socket.inetAddress.isLoopbackAddress) { "Expected a loopback peer" }
            val connection = if (server is SecureListener) IncomingTls(socket as TlsTransport, server.ssl) else socket
            register(id, connection)
            return buildJsonObject {
                put("id", id)
                put("address", socket.inetAddress.hostAddress)
                put("port", socket.port)
                put("family", "IPv${socket.inetAddress.family}")
                put("localAddress", socket.localAddress.hostAddress)
                put("localPort", socket.localPort)
            }
        } catch (error: Throwable) {
            synchronized(connections) { connections.remove(id) }
            socket.close()
            throw error
        }
    }

    private fun bindDatagram(id: Long, args: JsonArray): JsonElement {
        val endpoint = access.datagramListener(args[1].jsonPrimitive.content, args[2].jsonPrimitive.int)
        val local = InetAddress.getByName(endpoint.host)
        require(local.family == args[3].jsonPrimitive.int) { "EINVAL" }
        val socket = MulticastSocket(null).apply { reuseAddress = false }
        try {
            register(id, socket)
            socket.bind(InetSocketAddress(local, endpoint.port))
            return buildJsonObject {
                put("id", id)
                put("localAddress", endpoint.host)
                put("localPort", socket.localPort)
                put("family", "IPv${local.family}")
                put("recvBufferSize", socket.receiveBufferSize)
                put("sendBufferSize", socket.sendBufferSize)
            }
        } catch (error: Throwable) {
            synchronized(connections) { connections.remove(id) }
            socket.close()
            throw error
        }
    }

    private fun sendDatagram(socket: DatagramSocket, args: JsonArray): JsonPrimitive {
        val endpoint = SocketEndpoint(args[2].jsonPrimitive.content, args[3].jsonPrimitive.int, Transport.UDP)
        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
        check(!socket.isConnected && socket.localAddress.isLoopbackAddress)
        val target = resolve(endpoint.host, socket.localAddress.family).first()
        check(target.isLoopbackAddress) { "Not a loopback address" }
        check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(endpoint.host)) { "Cleartext denied" }
        val bytes = Base64.decode(args[4].jsonPrimitive.content, Base64.DEFAULT)
        require(bytes.size <= 65507) { "EMSGSIZE" }
        socket.send(DatagramPacket(bytes, bytes.size, target, endpoint.port))
        return JsonPrimitive(bytes.size)
    }

    private fun datagramOption(socket: DatagramSocket, name: String, value: JsonPrimitive) {
        val ipv6 = socket.localAddress.family == 6
        if (name == "multicastInterface") {
            val address = value.content
            require(address == if (ipv6) "::1" else "127.0.0.1") { "EACCES" }
            val target = NetworkInterface.getByInetAddress(InetAddress.getByName(address))
            require(target != null && target.isLoopback) { "EACCES" }
            (socket as MulticastSocket).networkInterface = target
            return
        }
        val key = when (name) {
            "ttl" -> if (ipv6) OsConstants.IPV6_UNICAST_HOPS else OsConstants.IP_TTL
            "multicastTTL" -> if (ipv6) OsConstants.IPV6_MULTICAST_HOPS else OsConstants.IP_MULTICAST_TTL
            "multicastLoopback" -> if (ipv6) OsConstants.IPV6_MULTICAST_LOOP else OsConstants.IP_MULTICAST_LOOP
            else -> error("ENOTSUP")
        }
        val level = if (ipv6) OsConstants.IPPROTO_IPV6 else OsConstants.IPPROTO_IP
        val number = if (name == "multicastLoopback") {
            if (value.boolean) 1 else 0
        } else value.int.also { require(it in 0..255) }
        ParcelFileDescriptor.fromDatagramSocket(socket).use { file ->
            Os.setsockoptInt(file.fileDescriptor, level, key, number)
        }
    }

    private fun handshake(id: Long, accepted: IncomingTls, policy: TlsPolicy): JsonElement {
        val peer = accepted.socket
        val context = policy.withIdentity(accepted.context, access.tlsTrustManager, server = true)
        val socket = context.socketFactory.createSocket(peer, peer.inetAddress.hostAddress, peer.port, true) as SSLSocket
        try {
            socket.useClientMode = false
            synchronized(transports) { transports[socket] = peer }
            configureTls(socket, policy)
            socket.startHandshake()
            if (policy.requestCert) policy.verify(socket.session, client = true)
            synchronized(connections) {
                check(!closed && connections[id] === accepted) { "Socket closed" }
                connections[id] = socket
            }
            return tlsDetails(socket)
        } catch (failure: Throwable) {
            socket.close()
            throw failure
        }
    }

    private fun configureTls(socket: SSLSocket, policy: TlsPolicy) {
        synchronized(transports) { transports[socket]?.trace = policy.trace }
        policy.configure(socket)
        policy.limitRenegotiation(socket)
        synchronized(policies) { policies[socket] = policy }
    }

    private fun exportKeyingMaterial(connection: Closeable, args: JsonArray): JsonPrimitive {
        check(connection is SSLSocket && !connection.isClosed) { "ERR_TLS_INVALID_STATE" }
        if (Build.VERSION.SDK_INT < 31 || !SSLSockets.isSupportedSocket(connection)) error("ENOTSUP")
        val length = args[2].jsonPrimitive.int
        val label = args[3].jsonPrimitive.content
        val context = args[4].jsonPrimitive.contentOrNull?.let { Base64.decode(it, Base64.NO_WRAP) }
        require(length > 0) { "ERR_OUT_OF_RANGE" }
        require(label.all { it.code in 1..127 }) { "ERR_INVALID_ARG_VALUE" }
        val bytes = SSLSockets.exportKeyingMaterial(connection, label, context, length) ?: error("ERR_TLS_INVALID_STATE")
        return try {
            JsonPrimitive(Base64.encodeToString(bytes, Base64.NO_WRAP))
        } finally {
            bytes.fill(0)
        }
    }

    private fun tlsDetails(socket: SSLSocket) = buildJsonObject {
        val session = socket.session
        put("protocol", session.protocol)
        put("cipher", session.cipherSuite)
        if (socket.useClientMode) {
            val transport = synchronized(transports) { transports[socket] }
            transport?.group?.let { put("group", it) }
            transport?.ticket?.let { put("ticket", Base64.encodeToString(it, Base64.NO_WRAP)) }
        }
        if (Build.VERSION.SDK_INT >= 29) put("alpnProtocol", socket.applicationProtocol)
        // 只比较同一会话观察到的公开会话编号，不向脚本交付会话密钥或序列化状态。
        val id = session.id
        val reused = id.isNotEmpty() && synchronized(sessionIds) {
            val key = "${socket.useClientMode}:${session.peerHost}:" + Base64.encodeToString(id, Base64.NO_WRAP)
            !sessionIds.add(key)
        }
        put("reused", reused)
        if (session is ExtendedSSLSession) {
            val algorithms = runCatching {
                val local = session.localSupportedSignatureAlgorithms.toSet()
                session.peerSupportedSignatureAlgorithms.filter { it in local }.map { name ->
                    val pair = name.uppercase().split("WITH", limit = 2)
                    JsonPrimitive(if (pair.size == 2) pair[1] + "+" + pair[0] else name)
                }
            }.getOrDefault(emptyList())
            put("sharedSigalgs", JsonArray(algorithms))
            if (!socket.useClientMode) {
                val name = runCatching { session.requestedServerNames.filterIsInstance<SNIHostName>().firstOrNull() }.getOrNull()
                if (name != null) put("servername", name.asciiName)
            }
        }
        val chain = runCatching { session.peerCertificates }.getOrNull().orEmpty()
        chain.firstOrNull()?.let { put("certificate", Base64.encodeToString(it.encoded, Base64.NO_WRAP)) }
        if (chain.size > 1) {
            put("issuers", JsonArray(chain.drop(1).take(8).map { JsonPrimitive(Base64.encodeToString(it.encoded, Base64.NO_WRAP)) }))
        }
        session.localCertificates?.firstOrNull()?.let {
            put("localCertificate", Base64.encodeToString(it.encoded, Base64.NO_WRAP))
        }
    }

    private fun resolve(host: String, family: Int): List<InetAddress> {
        require(family == 0 || family == 4 || family == 6)
        val addresses = InetAddress.getAllByName(host).filter {
            family == 0 || family == it.family
        }
        check(addresses.isNotEmpty()) { "ENOTFOUND" }
        return addresses
    }

    private val InetAddress.family: Int
        get() = if (this is Inet4Address) 4 else 6

    private fun lookup(host: String, family: Int): JsonArray {
        if (!access.allowsLookup(host)) throw SecurityException("DNS lookup denied")
        return JsonArray(resolve(host, family).map {
            buildJsonObject {
                put("address", it.hostAddress)
                put("family", it.family)
            }
        })
    }

    private fun connect(
        id: Long,
        endpoint: SocketEndpoint,
        family: Int,
        timeout: Int,
        settings: JsonObject?,
        serverName: String?,
    ): JsonElement {
        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
        val (host, _, transport) = endpoint
        val tlsHost = if (transport == Transport.TLS) access.serverName(endpoint, serverName) else host
        if (transport != Transport.TLS) {
            check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)) { "Cleartext denied" }
        }
        val addresses = resolve(host, family)
        if (timeout > 0 && family == 0 && transport != Transport.UDP) {
            for (address in addresses.dropLast(1)) {
                try {
                    return connectAddress(id, endpoint, address, timeout.coerceAtLeast(10), settings, tlsHost)
                } catch (_: IOException) {
                    // 仅在同一授权主机的候选地址间回退，不更改端口、协议或证书校验。
                }
            }
            return connectAddress(id, endpoint, addresses.last(), 0, settings, tlsHost)
        }
        return connectAddress(id, endpoint, addresses.first(), 0, settings, tlsHost)
    }

    private fun connectAddress(
        id: Long,
        endpoint: SocketEndpoint,
        address: InetAddress,
        timeout: Int,
        settings: JsonObject?,
        tlsHost: String,
    ): JsonElement {
        val (host, port, transport) = endpoint
        val peer = InetSocketAddress(address, port)
        val socket = when (transport) {
            Transport.UDP -> MulticastSocket(null).apply { reuseAddress = false }
            Transport.TLS -> TlsTransport(log = onTrace)
            Transport.TCP -> Socket()
        }
        try {
            register(id, socket)
            val local: InetSocketAddress
            var encrypted: SSLSocket? = null
            if (socket is DatagramSocket) {
                socket.connect(peer)
                local = socket.localSocketAddress as InetSocketAddress
            } else {
                socket as Socket
                socket.connect(peer, timeout)
                local = socket.localSocketAddress as InetSocketAddress
                if (transport == Transport.TLS) {
                    val policy = TlsPolicy(settings)
                    val client = policy.withIdentity(access.tlsContext, access.tlsTrustManager, server = false)
                    val tls = client.socketFactory.createSocket(socket, tlsHost, port, true) as SSLSocket
                    synchronized(transports) { transports[tls] = socket as TlsTransport }
                    configureTls(tls, policy)
                    tls.sslParameters = tls.sslParameters.apply {
                        endpointIdentificationAlgorithm = "HTTPS"
                        if (tlsHost != host) serverNames = listOf(SNIHostName(tlsHost))
                    }
                    tls.startHandshake()
                    policy.verify(tls.session)
                    encrypted = tls
                    synchronized(connections) {
                        check(!closed && connections[id] === socket) { "Socket closed" }
                        connections[id] = tls
                    }
                }
            }
            return buildJsonObject {
                put("id", id)
                put("address", address.hostAddress)
                put("port", port)
                put("family", "IPv${address.family}")
                put("localAddress", local.address.hostAddress)
                put("localPort", local.port)
                if (socket is DatagramSocket) {
                    put("recvBufferSize", socket.receiveBufferSize)
                    put("sendBufferSize", socket.sendBufferSize)
                }
                encrypted?.let { put("tls", tlsDetails(it)) }
            }
        } catch (error: Throwable) {
            synchronized(connections) {
                connections.remove(id)
            }
            socket.close()
            throw error
        }
    }

    private fun read(connection: Closeable): JsonElement {
        val bytes = ByteArray(65536)
        val count = when (connection) {
            is DatagramSocket -> {
                val packet = DatagramPacket(bytes, bytes.size)
                connection.receive(packet)
                if (!connection.isConnected) {
                    check(packet.address.isLoopbackAddress)
                    return buildJsonObject {
                        put("address", packet.address.hostAddress)
                        put("port", packet.port)
                        put("family", "IPv${packet.address.family}")
                        put("data", Base64.encodeToString(bytes, 0, packet.length, Base64.NO_WRAP))
                    }
                }
                packet.length
            }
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
                require(bytes.size <= 65507)
                connection.send(DatagramPacket(bytes, bytes.size, connection.remoteSocketAddress))
            }
            is Socket -> connection.getOutputStream().write(bytes)
            is BoundTcp -> connection.write(bytes)
            else -> error("Unsupported socket")
        }
        return JsonPrimitive(bytes.size)
    }

    suspend fun perform(callId: Long, args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
        val method = args[0].jsonPrimitive.content
        when (method) {
            "lookup" -> lookup(args[1].jsonPrimitive.content, args[2].jsonPrimitive.int)
            "record" -> access.queryRecord(
                args[1].jsonPrimitive.content,
                args[2].jsonPrimitive.int,
                context,
                args.getOrNull(3)?.jsonPrimitive?.contentOrNull,
                args.getOrNull(4)?.jsonPrimitive?.contentOrNull,
            )
            "reverse" -> {
                val ip = args[1].jsonPrimitive.content
                if (!access.allowsLookup(ip)) throw SecurityException("DNS lookup denied")
                require(ip.matches(Regex("[0-9a-fA-F:.]+"))) { "EINVAL" }
                val address = InetAddress.getByName(ip)
                val host = address.canonicalHostName
                if (host == address.hostAddress) error("ENOTFOUND")
                JsonPrimitive(host)
            }
            "listen" -> listen(callId, args)
            "bindDatagram" -> bindDatagram(callId, args)
            "connect" -> {
                val endpoint = SocketEndpoint(
                    args[1].jsonPrimitive.content,
                    args[2].jsonPrimitive.int,
                    Transport.valueOf(args[3].jsonPrimitive.content),
                )
                connect(
                    callId,
                    endpoint,
                    args[4].jsonPrimitive.int,
                    args.getOrNull(5)?.jsonPrimitive?.int ?: 0,
                    args.getOrNull(6) as? JsonObject,
                    args.getOrNull(7)?.jsonPrimitive?.contentOrNull,
                )
            }
            "close" -> {
                val connection = synchronized(connections) { connections.remove(args[1].jsonPrimitive.long) }
                connection?.close()
                JsonNull
            }
            "reset" -> {
                val id = args[1].jsonPrimitive.long
                val connection = synchronized(connections) {
                    val target = connections[id]
                    require(target is Socket || target is BoundTcp && target.isConnected) { "ERR_INVALID_HANDLE_TYPE" }
                    connections.remove(id)
                }
                when (connection) {
                    is Socket -> connection.use { it.setSoLinger(true, 0) }
                    is BoundTcp -> connection.reset()
                }
                JsonNull
            }
            else -> {
                val connection = checkNotNull(synchronized(connections) { connections[args[1].jsonPrimitive.long] }) {
                    "Socket closed"
                }
                when (method) {
                    "membership" -> {
                        val socket = connection as DatagramSocket
                        val group = access.multicastGroup(args[2].jsonPrimitive.content)
                        if (socket.isConnected || socket.localAddress.hostAddress != "127.0.0.1") {
                            throw SecurityException("Only bound IPv4 loopback sockets can join groups")
                        }
                        ParcelFileDescriptor.fromDatagramSocket(socket).use { file ->
                            RuntimePlatform.membership(file, group, args[3].jsonPrimitive.boolean, args[4].jsonPrimitive.boolean)
                        }
                        JsonNull
                    }
                    "adopt" -> {
                        val socket = connection as BoundTcp
                        socket.listen(args[2].jsonPrimitive.int)
                        socket.details(args[1].jsonPrimitive.long)
                    }
                    "connectBound" -> {
                        val host = args[2].jsonPrimitive.content
                        val port = args[3].jsonPrimitive.int
                        if (!access.allows(SocketEndpoint(host, port, Transport.TCP))) throw SecurityException("Socket endpoint denied")
                        check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)) { "Cleartext denied" }
                        val socket = connection as BoundTcp
                        socket.connect(resolve(host, args[4].jsonPrimitive.int), port)
                        socket.details(args[1].jsonPrimitive.long)
                    }
                    "accept" -> accept(callId, connection)
                    "clientHello" -> (connection as IncomingTls).socket.clientHello()
                    "handshake" -> handshake(
                        args[1].jsonPrimitive.long,
                        connection as IncomingTls,
                        TlsPolicy(args.getOrNull(2) as? JsonObject),
                    )
                    "exportKeyingMaterial" -> exportKeyingMaterial(connection, args)
                    "renegotiate" -> {
                        val socket = connection as SSLSocket
                        val policy = synchronized(policies) { checkNotNull(policies[socket]) }
                        val transport = synchronized(transports) { checkNotNull(transports[socket]) }
                        policy.renegotiate(socket, transport, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull)
                        tlsDetails(socket)
                    }
                    "read" -> read(connection)
                    "sendDatagram" -> sendDatagram(connection as DatagramSocket, args)
                    "write" -> write(connection, args[2].jsonPrimitive.content)
                    "option" -> {
                        val value = args[3].jsonPrimitive
                        val name = args[2].jsonPrimitive.content
                        if (connection is BoundTcp) connection.option(name, value) else when (name) {
                            "noDelay" -> (connection as Socket).tcpNoDelay = value.boolean
                            "keepAlive" -> (connection as Socket).keepAlive = value.boolean
                            "trace" -> synchronized(transports) {
                                checkNotNull(transports[connection as SSLSocket]).trace = value.boolean
                            }
                            "disableRenegotiation" -> synchronized(policies) {
                                checkNotNull(policies[connection as SSLSocket]).disableRenegotiation()
                            }
                            "trafficClass" -> (connection as Socket).trafficClass = value.int
                            "recvBufferSize" -> (connection as DatagramSocket).receiveBufferSize = value.int
                            "sendBufferSize" -> (connection as DatagramSocket).sendBufferSize = value.int
                            "broadcast" -> (connection as DatagramSocket).broadcast = value.boolean
                            "ttl", "multicastTTL", "multicastLoopback", "multicastInterface" ->
                                datagramOption(connection as DatagramSocket, name, value)
                            else -> error("ENOTSUP")
                        }
                        JsonNull
                    }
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
        val active = synchronized(connections) {
            closed = true
            connections.values.toList().also { connections.clear() }
        }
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
