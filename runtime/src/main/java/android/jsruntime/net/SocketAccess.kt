package android.jsruntime.net

import android.content.Context
import android.jsruntime.net.tls.TlsPolicy
import android.jsruntime.net.tls.TlsSessions
import android.jsruntime.net.tls.TlsTransport
import android.jsruntime.platform.RuntimePlatform
import android.net.ssl.SSLSockets
import android.os.Build
import android.os.ParcelFileDescriptor
import android.security.NetworkSecurityPolicy
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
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
import java.net.SocketTimeoutException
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

private fun numericAddress(host: String): InetAddress? {
    if ('\u0000' in host) return null
    val family = if (':' in host) OsConstants.AF_INET6 else OsConstants.AF_INET
    return Os.inet_pton(family, host)
}

val InetAddress.socketAddressText: String
    get() = when {
        this is Inet4Address -> checkNotNull(hostAddress)
        isLoopbackAddress -> "::1"
        isAnyLocalAddress -> "::"
        else -> checkNotNull(hostAddress)
    }

/**
 * 精确授权本机 IP 和端口。通配地址会在所有对应接口监听，端口 0 只授权临时端口。
 * 提供 tlsContext 或 tlsContextFactory 时只接受 TLS。工厂在后台按需创建含同一服务身份的独立上下文。
 * 工厂抛错会终止当前连接。脚本会话回收时释放缓存引用，不触碰宿主提供的其他上下文。
 */
data class ListenEndpoint(
    val port: Int,
    val host: String = "127.0.0.1",
    val tlsContext: SSLContext? = null,
    val tlsContextFactory: (() -> SSLContext)? = null,
) {
    val address = requireNotNull(numericAddress(host)) { "Expected a numeric listen address" }
    val secure: Boolean get() = tlsContext != null || tlsContextFactory != null

    init {
        require(port in 0..65535)
    }
}

/**
 * 出站、独立域名查询和本机监听分别授权。出站 TLS 默认使用系统信任链。
 * 出站连接只向创建它的会话交付实际尝试过的目标地址，不返回未尝试的候选列表。
 * 自定义 lookup 的每个数字地址还需同端口、同协议授权。TLS 在原端点与地址端点均需允许实际使用的服务名。
 * dnsServers 按规范化的 IP 或 IP 与端口映射到宿主解析器。脚本不能自行增加地址或绕过域名授权。
 * dnsRoutes 仅在脚本选择来源 IP 时使用。未授权的来源与服务器组合会被拒绝。
 * boundSockets 为每个会话预留指定的明文 TCP 地址，失败时会话初始化失败。未领取的端口随会话关闭。
 * multicastGroups 允许在已绑定的 UDP 接口加入指定的 IPv4 或 IPv6 组。组播发送另需出站授权。
 * tlsServerNames 按已授权的 TLS 端点列出附加 SNI 名称。最终主机名校验使用选定的名称。
 * API 31 起，已握手的系统 TLS 套接字可导出本连接的应用协议数据。只返回本连接实际收到的公开握手字段。
 * 只传 tlsTrustManager 时，未请求恢复的客户端使用独立系统缓存。显式传入 tlsContext 时保留其身份和宿主管理的缓存。
 * 自定义 tlsContext 与脚本客户端证书同时使用时，tlsTrustManager 应传入该上下文原有的信任管理器。
 */
class SocketAccess(
    endpoints: Set<SocketEndpoint> = emptySet(),
    lookups: Set<String> = emptySet(),
    tlsContext: SSLContext? = null,
    listeners: Set<ListenEndpoint> = emptySet(),
    val records: DnsRecords? = null,
    datagramListeners: Set<ListenEndpoint> = emptySet(),
    dnsServers: Map<String, DnsRecords> = emptyMap(),
    boundSockets: List<ListenEndpoint> = emptyList(),
    dnsRoutes: Map<DnsRoute, DnsRecords> = emptyMap(),
    multicastGroups: Set<InetAddress> = emptySet(),
    tlsServerNames: Map<SocketEndpoint, Set<String>> = emptyMap(),
    val tlsTrustManager: X509TrustManager? = null,
) {
    private val suppliedContext = tlsContext
    val tlsContext: SSLContext = tlsContext ?: tlsTrustManager?.let { manager ->
        SSLContext.getInstance("TLS").apply { init(null, arrayOf(manager), null) }
    } ?: SSLContext.getDefault()
    fun newClientContext(): SSLContext = suppliedContext ?: SSLContext.getInstance("TLS").apply {
        init(null, tlsTrustManager?.let { arrayOf(it) }, null)
    }
    private val groups = multicastGroups.toSet().also { entries ->
        require(entries.all { it.isMulticastAddress }) { "Expected a multicast address" }
    }

    fun multicastGroup(name: String) = numericAddress(name)?.takeIf { it in groups }
        ?: throw SecurityException("Multicast group denied")
    val dnsServers = dnsServers.toMap()
    val dnsRoutes = dnsRoutes.toMap()
    val boundSockets = boundSockets.toList().also { entries ->
        require(entries.none { it.secure }) { "Expected plain TCP reservations" }
    }
    private val allowed = endpoints.map { it.copy(host = it.host.lowercase()) }.toSet()
    private val sni = tlsServerNames.entries.associate { (endpoint, names) ->
        require(endpoint.transport == Transport.TLS && allows(endpoint)) { "SNI requires an authorized TLS endpoint" }
        endpoint.copy(host = endpoint.host.lowercase()) to names.map { SNIHostName(it).asciiName.lowercase() }.toSet()
    }
    private val names = lookups.map { it.lowercase() }.toSet()
    private val bindings = listeners.toSet()
    private val datagrams = datagramListeners.toSet().also { entries ->
        require(entries.none { it.secure }) { "UDP listeners cannot use a TLS context" }
    }

    fun allows(endpoint: SocketEndpoint): Boolean = endpoint.copy(host = endpoint.host.lowercase()) in allowed

    /** 脚本不能将已授权的域名重定向到未经宿主授权的地址，也不能用地址授权改变证书校验名称。 */
    fun checkDestination(endpoint: SocketEndpoint, address: InetAddress, serverName: String) {
        val target = allowed.firstOrNull {
            it.port == endpoint.port && it.transport == endpoint.transport && numericAddress(it.host) == address
        } ?: throw SecurityException("Socket endpoint denied")
        if (target.transport == Transport.TLS) {
            serverName(target, serverName)
        } else {
            check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(target.host)) { "Cleartext denied" }
        }
    }

    fun serverName(endpoint: SocketEndpoint, value: String?): String {
        if (value.isNullOrEmpty() || value.equals(endpoint.host, ignoreCase = true)) return endpoint.host
        val names = sni[endpoint.copy(host = endpoint.host.lowercase())]
        if (names == null || value.lowercase() !in names) throw SecurityException("TLS server name denied")
        return value
    }

    fun allowsLookup(host: String): Boolean = host.isNotBlank() && host.lowercase() in names

    fun listener(host: String, port: Int, secure: Boolean): ListenEndpoint {
        val address = numericAddress(host)
        return bindings.singleOrNull { it.address == address && it.port == port && it.secure == secure }
            ?: throw SecurityException("Listener endpoint denied")
    }

    fun datagramListener(host: String, port: Int): ListenEndpoint {
        val address = numericAddress(host)
        return datagrams.singleOrNull { it.address == address && it.port == port }
            ?: throw SecurityException("UDP listener denied")
    }

    /** 无显式 bind 的发送优先使用已授权的回环临时端口，只有一个同族候选时也可直接使用。 */
    fun datagramAddress(ipv4: Boolean): String? {
        val candidates = datagrams.filter { it.port == 0 && (it.address is Inet4Address) == ipv4 }
        val local = candidates.firstOrNull { it.address.isLoopbackAddress } ?: candidates.singleOrNull()
        return local?.address?.socketAddressText
    }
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
    private val sessions = TlsSessions(access)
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

    private class IncomingTls(val socket: TlsTransport, val endpoint: ListenEndpoint) : Closeable {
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

    private fun listen(id: Long, args: JsonArray): JsonElement {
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
            register(id, server)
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
            val connection = if (server is SecureListener) IncomingTls(socket as TlsTransport, server.endpoint) else socket
            register(id, connection)
            return buildJsonObject {
                put("id", id)
                put("address", socket.inetAddress.socketAddressText)
                put("port", socket.port)
                put("family", "IPv${socket.inetAddress.family}")
                put("localAddress", socket.localAddress.socketAddressText)
                put("localPort", socket.localPort)
            }
        } catch (error: Throwable) {
            synchronized(connections) { connections.remove(id) }
            socket.close()
            throw error
        }
    }

    // DatagramSocket.receive 与 connect、disconnect 使用同一对象锁。读端单独持有描述符，避免空闲收包阻止切换对端。
    private class SessionDatagram : MulticastSocket(null) {
        private var reader: ParcelFileDescriptor? = null
        private var binding: InetSocketAddress? = null

        init {
            reuseAddress = false
        }

        fun bindListener(address: InetAddress, port: Int) {
            bind(InetSocketAddress(address, port))
            binding = InetSocketAddress(address, localPort)
        }

        @Synchronized
        fun disconnectPeer() {
            val local = binding ?: throw SecurityException("UDP listener denied")
            disconnect()
            // Android 在断开绑定到端口 0 的 UDP 时可能释放端口，Java 对象仍缓存旧编号。
            ParcelFileDescriptor.fromDatagramSocket(this).use { file ->
                val descriptor = file.fileDescriptor
                if ((Os.getsockname(descriptor) as InetSocketAddress).port == 0) {
                    Os.bind(descriptor, local.address, local.port)
                }
                val actual = Os.getsockname(descriptor) as InetSocketAddress
                check(actual.port == local.port && (local.address.isAnyLocalAddress || actual.address == local.address)) {
                    "EADDRNOTAVAIL"
                }
            }
        }

        fun readPacket(bytes: ByteArray): JsonElement {
            val file = synchronized(this) {
                check(!isClosed) { "EBADF" }
                reader ?: ParcelFileDescriptor.fromDatagramSocket(this).also { reader = it }
            }
            val remote = InetSocketAddress(0)
            val size = Os.recvfrom(file.fileDescriptor, bytes, 0, bytes.size, 0, remote)
            return buildJsonObject {
                put("address", remote.address.socketAddressText)
                put("port", remote.port)
                put("family", if (remote.address is Inet4Address) "IPv4" else "IPv6")
                put("data", Base64.encodeToString(bytes, 0, size, Base64.NO_WRAP))
            }
        }

        @Synchronized
        override fun close() {
            try {
                reader?.use {
                    try {
                        Os.shutdown(it.fileDescriptor, OsConstants.SHUT_RDWR)
                    } catch (_: ErrnoException) {
                        // 未连接的 UDP 没有对端，仍要释放用于读取的描述符。
                    }
                }
            } finally {
                reader = null
                super.close()
            }
        }
    }

    private fun bindDatagram(id: Long, args: JsonArray): JsonElement {
        val endpoint = access.datagramListener(args[1].jsonPrimitive.content, args[2].jsonPrimitive.int)
        val local = endpoint.address
        require(local.family == args[3].jsonPrimitive.int) { "EINVAL" }
        val socket = SessionDatagram()
        try {
            register(id, socket)
            socket.bindListener(local, endpoint.port)
            return buildJsonObject {
                put("id", id)
                put("localAddress", local.socketAddressText)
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

    private fun datagramPeer(socket: DatagramSocket, args: JsonArray): InetSocketAddress {
        val endpoint = SocketEndpoint(args[2].jsonPrimitive.content, args[3].jsonPrimitive.int, Transport.UDP)
        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
        check(!socket.isConnected)
        val target = resolve(endpoint.host, socket.localAddress.family).first()
        check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(endpoint.host)) { "Cleartext denied" }
        return InetSocketAddress(target, endpoint.port)
    }

    private fun sendDatagram(socket: DatagramSocket, args: JsonArray): JsonPrimitive {
        val target = datagramPeer(socket, args)
        val bytes = Base64.decode(args[4].jsonPrimitive.content, Base64.DEFAULT)
        socket.send(DatagramPacket(bytes, bytes.size, target))
        return JsonPrimitive(bytes.size)
    }

    private fun multicastInterface(socket: DatagramSocket, host: String?): NetworkInterface? {
        val local = socket.localAddress
        if (host.isNullOrEmpty() && local.isAnyLocalAddress) return null
        val address = if (host.isNullOrEmpty()) local else numericAddress(host.substringBefore('%'))
        require(address != null && address.family == local.family) { "EINVAL" }
        val zone = host?.substringAfter('%', "").orEmpty()
        val target = when {
            zone.isNotEmpty() -> zone.toIntOrNull()?.let(NetworkInterface::getByIndex) ?: NetworkInterface.getByName(zone)
            address.isAnyLocalAddress -> if (local.isAnyLocalAddress) return null else NetworkInterface.getByInetAddress(local)
            else -> NetworkInterface.getByInetAddress(address)
        }
        requireNotNull(target) { "ENODEV" }
        if (!local.isAnyLocalAddress && NetworkInterface.getByInetAddress(local)?.index != target.index) {
            throw SecurityException("Multicast interface denied")
        }
        return target
    }

    private fun datagramOption(socket: DatagramSocket, name: String, value: JsonPrimitive) {
        val ipv6 = socket.localAddress.family == 6
        if (name == "multicastInterface") {
            val target = multicastInterface(socket, value.content)
            (socket as MulticastSocket).networkInterface = requireNotNull(target) { "ENODEV" }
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

    private fun handshake(id: Long, accepted: IncomingTls, settings: JsonObject?): JsonElement {
        val peer = accepted.socket
        val policy = TlsPolicy(settings)
        val context = sessions.server(accepted.endpoint, settings, policy)
        val socket = context.socketFactory.createSocket(peer, peer.inetAddress.hostAddress, peer.port, true) as SSLSocket
        try {
            socket.useClientMode = false
            synchronized(transports) { transports[socket] = peer }
            configureTls(socket, policy)
            socket.startHandshake()
            policy.verifyGroup(peer)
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
        val resumed = synchronized(transports) { transports[socket]?.resumed(session.protocol) }
        put("reused", resumed == true)
        sessions.session(socket)?.let { put("session", it) }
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

    private class ConnectFailure(val error: IOException) : IOException(error)
    private data class Candidate(val address: InetAddress, val family: Int)

    private fun destinations(
        endpoint: SocketEndpoint,
        family: Int,
        serverName: String,
        candidates: JsonArray?,
    ): List<InetAddress> {
        if (candidates == null) return resolve(endpoint.host, family)
        require(candidates.isNotEmpty() && endpoint.transport != Transport.UDP) { "EINVAL" }
        return candidates.map {
            val address = requireNotNull(numericAddress(it.jsonPrimitive.content)) { "EINVAL" }
            access.checkDestination(endpoint, address, serverName)
            address
        }
    }

    private suspend fun connect(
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
        val (host, port, transport) = endpoint
        val peer = InetSocketAddress(address, port)
        val socket = when (transport) {
            Transport.UDP -> SessionDatagram()
            Transport.TLS -> TlsTransport(log = onTrace)
            Transport.TCP -> Socket()
        }
        try {
            register(id, socket)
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
                    val connection = socket as TlsTransport
                    val policy = TlsPolicy(settings)
                    val client = sessions.select(endpoint, tlsHost, settings, policy)
                    val tls = client.context.socketFactory.createSocket(socket, tlsHost, port, true) as SSLSocket
                    synchronized(transports) { transports[tls] = connection }
                    configureTls(tls, policy)
                    tls.sslParameters = tls.sslParameters.apply {
                        endpointIdentificationAlgorithm = "HTTPS"
                        if (tlsHost != host) serverNames = listOf(SNIHostName(tlsHost))
                    }
                    tls.startHandshake()
                    val resumed = connection.resumed(tls.session.protocol) == true
                    val previous = client.previousGroup?.takeIf { resumed }
                    policy.verifyGroup(connection, previous)
                    policy.verify(tls.session)
                    encrypted = tls
                    synchronized(connections) {
                        check(!closed && connections[id] === socket) { "Socket closed" }
                        sessions.connected(tls, client, connection.group ?: previous, resumed)
                        connections[id] = tls
                    }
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
                encrypted?.let { put("tls", tlsDetails(it)) }
            }
        } catch (error: Throwable) {
            val registered = synchronized(connections) { connections.remove(id) }
            if (registered is SSLSocket) sessions.release(registered, retained = false)
            socket.close()
            throw error
        }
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

    suspend fun perform(callId: Long, args: JsonArray) = perform(callId, args, null)

    /** 连接尝试按实际顺序回报，拨号前可跳过本次地址，回调失败或取消时停止后续尝试。 */
    suspend fun perform(
        callId: Long,
        args: JsonArray,
        attempt: (suspend (ConnectionAttempt) -> Unit)?,
    ): JsonElement = withContext(Dispatchers.IO) {
        val method = args[0].jsonPrimitive.content
        when (method) {
            "lookup" -> lookup(args[1].jsonPrimitive.content, args[2].jsonPrimitive.int)
            "record" -> access.queryRecord(
                args[1].jsonPrimitive.content,
                args[2].jsonPrimitive.int,
                context,
                args.getOrNull(3)?.jsonPrimitive?.contentOrNull,
                args.getOrNull(4)?.jsonPrimitive?.contentOrNull,
                args.getOrNull(5)?.jsonPrimitive?.long ?: 2000L,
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
                    args.getOrNull(8) as? JsonArray,
                    args.getOrNull(9) as? JsonArray,
                    attempt,
                )
            }
            "close" -> {
                val connection = synchronized(connections) { connections.remove(args[1].jsonPrimitive.long) }
                if (connection is SSLSocket) sessions.release(connection, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull == true)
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
                if (connection is SSLSocket) sessions.release(connection, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull == true)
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
                        require(group.family == socket.localAddress.family) { "EINVAL" }
                        val target = multicastInterface(socket, args[3].jsonPrimitive.contentOrNull)
                        val source = args[4].jsonPrimitive.contentOrNull?.let { name ->
                            requireNotNull(numericAddress(name)?.takeIf { it.family == group.family }) { "EINVAL" }
                        }
                        ParcelFileDescriptor.fromDatagramSocket(socket).use { file ->
                            RuntimePlatform.membership(file, group, target?.index ?: 0, source, args[5].jsonPrimitive.boolean)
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
                        val endpoint = SocketEndpoint(host, port, Transport.TCP)
                        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
                        check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)) { "Cleartext denied" }
                        val socket = connection as BoundTcp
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
                        socket.details(args[1].jsonPrimitive.long)
                    }
                    "accept" -> accept(callId, connection)
                    "clientHello" -> (connection as IncomingTls).socket.clientHello()
                    "handshake" -> handshake(
                        args[1].jsonPrimitive.long,
                        connection as IncomingTls,
                        args.getOrNull(2) as? JsonObject,
                    )
                    "exportKeyingMaterial" -> exportKeyingMaterial(connection, args)
                    "renegotiate" -> {
                        val socket = connection as SSLSocket
                        val policy = synchronized(policies) { checkNotNull(policies[socket]) }
                        val transport = synchronized(transports) { checkNotNull(transports[socket]) }
                        policy.renegotiate(socket, transport, args.getOrNull(2)?.jsonPrimitive?.booleanOrNull)
                        tlsDetails(socket)
                    }
                    "read" -> {
                        val data = read(connection)
                        val tickets = if (connection is SSLSocket) sessions.readCompleted(connection) else null
                        if (tickets.isNullOrEmpty()) data else buildJsonObject {
                            put("data", data)
                            put("tickets", tickets)
                        }
                    }
                    "sessionTickets" -> sessions.tickets(connection as SSLSocket)
                    "connectDatagram" -> {
                        val socket = connection as SessionDatagram
                        val remote = datagramPeer(socket, args)
                        socket.connect(remote)
                        buildJsonObject {
                            put("address", remote.address.socketAddressText)
                            put("port", remote.port)
                            put("localAddress", socket.localAddress.socketAddressText)
                            put("localPort", socket.localPort)
                        }
                    }
                    "disconnectDatagram" -> {
                        val socket = connection as SessionDatagram
                        socket.disconnectPeer()
                        JsonNull
                    }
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
                            "recvBufferSize" -> {
                                (connection as DatagramSocket).receiveBufferSize = value.int
                                return@withContext JsonPrimitive(connection.receiveBufferSize)
                            }
                            "sendBufferSize" -> {
                                (connection as DatagramSocket).sendBufferSize = value.int
                                return@withContext JsonPrimitive(connection.sendBufferSize)
                            }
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
        sessions.close()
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
