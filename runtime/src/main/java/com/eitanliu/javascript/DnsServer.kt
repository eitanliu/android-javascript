package com.eitanliu.javascript

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.IDN
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.PortUnreachableException
import java.net.Proxy
import java.net.Socket
import java.security.SecureRandom

/**
 * 在 SocketAccess.dnsServers 或 dnsRoutes 中显式配置的 DNS 服务器。
 * 仅向该地址和端口查询，UDP 应答截断时改用同一端点的 TCP。取消或超时关闭两种连接。
 * 不提供通用套接字权限，也不会更改系统 DNS。来源地址由宿主选择。
 */
class DnsServer(
    address: InetAddress,
    port: Int = 53,
    private val localAddress: InetAddress? = null,
) : DnsRecords {
    private val server = InetSocketAddress(address, port)
    private val random = SecureRandom()
    val name = when {
        port == 53 -> address.socketAddressText
        address is Inet4Address -> "${address.socketAddressText}:$port"
        else -> "[${address.socketAddressText}]:$port"
    }

    init {
        require(port in 1..65535)
        require(localAddress == null || localAddress.address.size == address.address.size)
    }

    override suspend fun query(name: String, type: Int) = query(name, type, 2000L)

    suspend fun query(name: String, type: Int, timeoutMillis: Long): ByteArray =
        withTimeoutOrNull(timeoutMillis) {
            val request = question(name, type)
            suspendCancellableCoroutine { continuation ->
                val udp = DatagramSocket(null)
                val tcp = Socket(Proxy.NO_PROXY)
                continuation.invokeOnCancellation {
                    udp.close()
                    try {
                        tcp.close()
                    } catch (_: IOException) {
                        // 已取消的请求不再交付关闭异常。
                    }
                }
                Dispatchers.IO.asExecutor().execute {
                    val result = runCatching {
                        udp.use {
                            tcp.use {
                                exchange(request, udp, tcp)
                            }
                        }
                    }.recoverCatching { failure ->
                        when (failure) {
                            is PortUnreachableException, is ConnectException -> error("ECONNREFUSED")
                            is IOException -> error("EBADRESP")
                            else -> throw failure
                        }
                    }
                    continuation.resumeWith(result)
                }
            }
        } ?: error("ETIMEOUT")

    private fun question(name: String, type: Int): ByteArray {
        val output = ByteArrayOutputStream()
        DataOutputStream(output).use { data ->
            data.writeShort(random.nextInt(65536))
            data.writeShort(0x0100)
            data.writeShort(1)
            repeat(3) { data.writeShort(0) }
            if (name != ".") {
                val ascii = IDN.toASCII(name.removeSuffix("."))
                for (label in ascii.split('.')) {
                    require(label.length in 1..63) { "EBADNAME" }
                    data.writeByte(label.length)
                    data.writeBytes(label)
                }
            }
            data.writeByte(0)
            require(output.size() - 12 <= 255) { "EBADNAME" }
            data.writeShort(type)
            data.writeShort(1)
        }
        return output.toByteArray()
    }

    private fun exchange(request: ByteArray, udp: DatagramSocket, tcp: Socket): ByteArray {
        if (localAddress != null) udp.bind(InetSocketAddress(localAddress, 0))
        udp.connect(server)
        udp.send(DatagramPacket(request, request.size, server))
        val buffer = ByteArray(65535)
        val packet = DatagramPacket(buffer, buffer.size)
        while (true) {
            packet.length = buffer.size
            udp.receive(packet)
            if (packet.length >= 12 && buffer[0] == request[0] && buffer[1] == request[1]) break
        }
        if (buffer[2].toInt() and 2 == 0) return answer(request, buffer.copyOf(packet.length))
        if (localAddress != null) tcp.bind(InetSocketAddress(localAddress, 0))
        tcp.connect(server)
        DataOutputStream(tcp.getOutputStream()).apply {
            writeShort(request.size)
            write(request)
            flush()
        }
        val input = DataInputStream(tcp.getInputStream())
        return answer(request, ByteArray(input.readUnsignedShort()).also(input::readFully))
    }

    private fun answer(request: ByteArray, response: ByteArray): ByteArray {
        check(response.size >= 12 && response[0] == request[0] && response[1] == request[1]) { "EBADRESP" }
        check(response[2].toInt() and 0xfa == 0x80) { "EBADRESP" }
        when (response[3].toInt() and 15) {
            0 -> Unit
            1 -> error("EFORMERR")
            2 -> error("ESERVFAIL")
            3 -> error("ENOTFOUND")
            4 -> error("ENOTIMP")
            5 -> error("EREFUSED")
            else -> error("EBADRESP")
        }
        check(response.size >= request.size && response[4].toInt() == 0 && response[5].toInt() == 1) { "EBADRESP" }
        check(request.copyOfRange(12, request.size).contentEquals(response.copyOfRange(12, request.size))) { "EBADRESP" }
        return response
    }
}
