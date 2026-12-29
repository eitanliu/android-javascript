package android.jsruntime.net

import android.security.NetworkSecurityPolicy
import android.system.Os
import android.system.OsConstants
import java.net.Inet4Address
import java.net.InetAddress
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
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

fun numericAddress(host: String): InetAddress? {
    if ('\u0000' in host) return null
    val family = if (':' in host) OsConstants.AF_INET6 else OsConstants.AF_INET
    return Os.inet_pton(family, host)
}

val InetAddress.family: Int
    get() = if (this is Inet4Address) 4 else 6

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
