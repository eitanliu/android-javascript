package android.jsruntime.net

import android.jsruntime.platform.RuntimePlatform
import android.os.ParcelFileDescriptor
import android.security.NetworkSecurityPolicy
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.DatagramPacket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface

// DatagramSocket.receive 与 connect、disconnect 使用同一对象锁。读端单独持有描述符，避免空闲收包阻止切换对端。
class SessionDatagram(private val access: SocketAccess) : MulticastSocket(null) {
    companion object {
        fun bind(access: SocketAccess, connections: SocketRegistry, id: Long, args: JsonArray): JsonElement {
            val endpoint = access.datagramListener(args[1].jsonPrimitive.content, args[2].jsonPrimitive.int)
            val local = endpoint.address
            require(local.family == args[3].jsonPrimitive.int) { "EINVAL" }
            val socket = SessionDatagram(access)
            try {
                connections.register(id, socket)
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
                connections.remove(id)
                socket.close()
                throw error
            }
        }
    }

    private var reader: ParcelFileDescriptor? = null
    private var binding: InetSocketAddress? = null

    init {
        reuseAddress = false
    }

    private fun bindListener(address: InetAddress, port: Int) {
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

    fun connectPeer(args: JsonArray): JsonElement {
        val remote = datagramPeer(args)
        connect(remote)
        return buildJsonObject {
            put("address", remote.address.socketAddressText)
            put("port", remote.port)
            put("localAddress", localAddress.socketAddressText)
            put("localPort", localPort)
        }
    }

    fun membership(args: JsonArray) {
        val group = access.multicastGroup(args[2].jsonPrimitive.content)
        require(group.family == localAddress.family) { "EINVAL" }
        val target = multicastInterface(args[3].jsonPrimitive.contentOrNull)
        val source = args[4].jsonPrimitive.contentOrNull?.let { name ->
            requireNotNull(numericAddress(name)?.takeIf { it.family == group.family }) { "EINVAL" }
        }
        ParcelFileDescriptor.fromDatagramSocket(this).use { file ->
            RuntimePlatform.membership(file, group, target?.index ?: 0, source, args[5].jsonPrimitive.boolean)
        }
    }

    fun option(name: String, value: JsonPrimitive): JsonElement {
        when (name) {
            "recvBufferSize" -> {
                receiveBufferSize = value.int
                return JsonPrimitive(receiveBufferSize)
            }
            "sendBufferSize" -> {
                sendBufferSize = value.int
                return JsonPrimitive(sendBufferSize)
            }
            "broadcast" -> broadcast = value.boolean
            "ttl", "multicastTTL", "multicastLoopback", "multicastInterface" -> datagramOption(name, value)
            else -> error("ENOTSUP")
        }
        return JsonNull
    }

    private fun datagramPeer(args: JsonArray): InetSocketAddress {
        val endpoint = SocketEndpoint(args[2].jsonPrimitive.content, args[3].jsonPrimitive.int, Transport.UDP)
        if (!access.allows(endpoint)) throw SecurityException("Socket endpoint denied")
        check(!isConnected)
        val target = resolveAddresses(endpoint.host, localAddress.family).first()
        check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(endpoint.host)) { "Cleartext denied" }
        return InetSocketAddress(target, endpoint.port)
    }

    fun sendDatagram(args: JsonArray): JsonPrimitive {
        val target = datagramPeer(args)
        val bytes = Base64.decode(args[4].jsonPrimitive.content, Base64.DEFAULT)
        send(DatagramPacket(bytes, bytes.size, target))
        return JsonPrimitive(bytes.size)
    }

    private fun multicastInterface(host: String?): NetworkInterface? {
        val local = localAddress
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

    private fun datagramOption(name: String, value: JsonPrimitive) {
        val ipv6 = localAddress.family == 6
        if (name == "multicastInterface") {
            val target = multicastInterface(value.content)
            networkInterface = requireNotNull(target) { "ENODEV" }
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
        ParcelFileDescriptor.fromDatagramSocket(this).use { file ->
            Os.setsockoptInt(file.fileDescriptor, level, key, number)
        }
    }
}
