package com.eitanliu.javascript

import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.put
import java.io.Closeable
import java.io.FileDescriptor
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicBoolean

/** 预留时只绑定回环地址。脚本接管后才监听，系统描述符不离开宿主。 */
class BoundTcp private constructor(private val descriptor: FileDescriptor, connected: Boolean) : Closeable {
    private val adopted = AtomicBoolean(connected)
    private val connected = AtomicBoolean(connected)
    private val listening = AtomicBoolean()
    private val closed = AtomicBoolean()

    val isConnected: Boolean
        get() = connected.get()

    companion object {
        fun bind(endpoint: ListenEndpoint): BoundTcp {
            require(endpoint.tlsContext == null)
            val address = InetAddress.getByName(endpoint.host)
            require(address.isLoopbackAddress)
            val family = if (address is Inet4Address) OsConstants.AF_INET else OsConstants.AF_INET6
            val fd = Os.socket(family, OsConstants.SOCK_STREAM, 0)
            try {
                Os.bind(fd, address, endpoint.port)
                return BoundTcp(fd, false)
            } catch (failure: Exception) {
                Os.close(fd)
                throw failure
            }
        }
    }

    fun details(id: Long) = buildJsonObject {
        val local = Os.getsockname(descriptor) as InetSocketAddress
        val remote = if (connected.get()) Os.getpeername(descriptor) as InetSocketAddress else local
        check(remote.address.isLoopbackAddress)
        put("id", id)
        put("address", if (remote.address is Inet4Address) remote.address.hostAddress else "::1")
        put("port", remote.port)
        put("family", if (remote.address is Inet4Address) "IPv4" else "IPv6")
        put("localAddress", if (local.address is Inet4Address) local.address.hostAddress else "::1")
        put("localPort", local.port)
    }

    fun listen(backlog: Int) {
        check(adopted.compareAndSet(false, true)) { "ERR_SOCKET_HANDLE_ADOPTED" }
        Os.listen(descriptor, backlog.coerceIn(1, 511))
        listening.set(true)
    }

    fun connect(addresses: List<InetAddress>, port: Int) {
        check(adopted.compareAndSet(false, true)) { "ERR_SOCKET_HANDLE_ADOPTED" }
        val local = Os.getsockname(descriptor) as InetSocketAddress
        val address = addresses.firstOrNull {
            it.isLoopbackAddress && it.address.size == local.address.address.size
        } ?: throw SecurityException("Expected a loopback peer of the same family")
        Os.connect(descriptor, address, port)
        connected.set(true)
    }

    fun accept(): BoundTcp {
        check(listening.get())
        return BoundTcp(Os.accept(descriptor, InetSocketAddress(0)), true)
    }

    fun read(bytes: ByteArray): Int {
        check(connected.get())
        val size = Os.read(descriptor, bytes, 0, bytes.size)
        return if (size == 0) -1 else size
    }

    fun write(bytes: ByteArray) {
        check(connected.get())
        var offset = 0
        while (offset < bytes.size) {
            val count = Os.write(descriptor, bytes, offset, bytes.size - offset)
            check(count > 0) { "EIO" }
            offset += count
        }
    }

    fun option(name: String, value: JsonPrimitive) {
        check(connected.get())
        when (name) {
            "noDelay" -> Os.setsockoptInt(descriptor, OsConstants.IPPROTO_TCP, OsConstants.TCP_NODELAY, if (value.boolean) 1 else 0)
            "keepAlive" -> Os.setsockoptInt(descriptor, OsConstants.SOL_SOCKET, OsConstants.SO_KEEPALIVE, if (value.boolean) 1 else 0)
            "trafficClass" -> Os.setsockoptInt(descriptor, OsConstants.IPPROTO_IP, OsConstants.IP_TOS, value.int)
            else -> error("ENOTSUP")
        }
    }

    fun end() {
        check(connected.get())
        Os.shutdown(descriptor, OsConstants.SHUT_WR)
    }

    fun reset() {
        check(connected.get())
        if (!closed.compareAndSet(false, true)) return
        try {
            ParcelFileDescriptor.dup(descriptor).use { RuntimePlatform.resetSocket(it) }
        } finally {
            Os.close(descriptor)
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        try {
            if (connected.get() || listening.get()) Os.shutdown(descriptor, OsConstants.SHUT_RDWR)
        } catch (_: ErrnoException) {
            // 未连接或对端已关闭的描述符仍须释放。
        } finally {
            Os.close(descriptor)
        }
    }
}
