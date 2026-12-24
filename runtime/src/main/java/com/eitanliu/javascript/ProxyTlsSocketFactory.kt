package com.eitanliu.javascript

import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketAddress
import javax.net.SocketFactory
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * 在发送代理请求或 CONNECT 前使用系统 TLS 认证代理。隧道中的 HTTPS 仍由目标客户端单独握手。
 * 连接阶段保留底层套接字，取消请求能中止连接或握手。
 */
class ProxyTlsSocketFactory(
    private val proxyHost: String,
    private val factory: SSLSocketFactory,
    private val verifier: HostnameVerifier,
) : SocketFactory() {
    override fun createSocket(): Socket = object : Socket() {
        @Volatile
        private var transport = Socket(Proxy.NO_PROXY)

        override fun connect(endpoint: SocketAddress) = connect(endpoint, 0)

        override fun connect(endpoint: SocketAddress, timeout: Int) {
            val raw = transport
            raw.connect(endpoint, timeout)
            val tls = factory.createSocket(raw, proxyHost, raw.port, true) as SSLSocket
            transport = tls
            tls.sslParameters = tls.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
            tls.startHandshake()
            if (!verifier.verify(proxyHost, tls.session)) {
                throw SSLPeerUnverifiedException("Proxy certificate does not match $proxyHost")
            }
        }

        override fun bind(bindpoint: SocketAddress?) = transport.bind(bindpoint)
        override fun getInputStream() = transport.getInputStream()
        override fun getOutputStream() = transport.getOutputStream()
        override fun getInetAddress(): InetAddress? = transport.inetAddress
        override fun getLocalAddress(): InetAddress = transport.localAddress
        override fun getLocalPort() = transport.localPort
        override fun getPort() = transport.port
        override fun getLocalSocketAddress(): SocketAddress? = transport.localSocketAddress
        override fun getRemoteSocketAddress(): SocketAddress? = transport.remoteSocketAddress
        override fun setSoTimeout(timeout: Int) = transport.setSoTimeout(timeout)
        override fun getSoTimeout() = transport.soTimeout
        override fun setTcpNoDelay(value: Boolean) = transport.setTcpNoDelay(value)
        override fun getTcpNoDelay() = transport.tcpNoDelay
        override fun setKeepAlive(value: Boolean) = transport.setKeepAlive(value)
        override fun getKeepAlive() = transport.keepAlive
        override fun isInputShutdown() = transport.isInputShutdown
        override fun isOutputShutdown() = transport.isOutputShutdown
        override fun isConnected() = transport.isConnected
        override fun isBound() = transport.isBound
        override fun isClosed() = transport.isClosed
        override fun shutdownInput() = transport.shutdownInput()
        override fun shutdownOutput() = transport.shutdownOutput()
        override fun close() = transport.close()
    }

    override fun createSocket(host: String, port: Int) = createSocket().apply {
        connect(InetSocketAddress(host, port))
    }

    override fun createSocket(host: InetAddress, port: Int) = createSocket().apply {
        connect(InetSocketAddress(host, port))
    }

    override fun createSocket(host: String, port: Int, local: InetAddress?, localPort: Int) = createSocket().apply {
        bind(InetSocketAddress(local, localPort))
        connect(InetSocketAddress(host, port))
    }

    override fun createSocket(host: InetAddress, port: Int, local: InetAddress?, localPort: Int) = createSocket().apply {
        bind(InetSocketAddress(local, localPort))
        connect(InetSocketAddress(host, port))
    }
}
