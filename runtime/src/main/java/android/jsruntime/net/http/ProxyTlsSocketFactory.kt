package android.jsruntime.net.http

import android.jsruntime.net.tls.TlsPolicy
import android.jsruntime.net.tls.TlsTransport
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketAddress
import java.util.WeakHashMap
import javax.net.SocketFactory
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

// 代理和隧道内的 TLS 各自持有一层套接字。流和选项必须转给当前层的真实连接。
private open class LayeredSocket(socket: Socket) : Socket() {
    @Volatile
    protected var transport = socket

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

/**
 * 在发送代理请求或 CONNECT 前使用系统 TLS 认证代理。隧道中的 HTTPS 仍由目标客户端单独握手。
 * 连接阶段保留底层套接字，取消请求能中止连接或握手。
 */
class ProxyTlsSocketFactory(
    private val proxyHost: String,
    private val factory: SSLSocketFactory,
    private val verifier: HostnameVerifier,
) : SocketFactory() {
    override fun createSocket(): Socket = object : LayeredSocket(Socket(Proxy.NO_PROXY)) {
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

/** 只观察目标的 TLS 握手，代理 CONNECT 的响应不会被当成目标握手记录。 */
class HttpsGroupSocketFactory(
    private val factory: SSLSocketFactory,
    private val policy: TlsPolicy,
) : SSLSocketFactory() {
    private val negotiated = WeakHashMap<Socket, TlsTransport>()

    override fun createSocket(socket: Socket, host: String, port: Int, autoClose: Boolean): Socket {
        val observer = TlsTransport {}
        val tunnel = object : LayeredSocket(socket) {
            override fun getInputStream() = observer.observeInput(super.getInputStream())
        }
        val tls = factory.createSocket(tunnel, host, port, autoClose) as SSLSocket
        try {
            policy.configure(tls)
            synchronized(negotiated) { negotiated[tls] = observer }
            return tls
        } catch (error: Exception) {
            tls.close()
            throw error
        }
    }

    fun verify(socket: Socket) {
        val observer = synchronized(negotiated) { checkNotNull(negotiated[socket]) }
        policy.verifyGroup(observer)
    }

    override fun getDefaultCipherSuites(): Array<String> = factory.defaultCipherSuites
    override fun getSupportedCipherSuites(): Array<String> = factory.supportedCipherSuites
    override fun createSocket(host: String, port: Int) = createSocket(Socket(host, port), host, port, true)
    override fun createSocket(host: InetAddress, port: Int) = createSocket(Socket(host, port), host.hostName, port, true)
    override fun createSocket(host: String, port: Int, local: InetAddress?, localPort: Int) =
        createSocket(Socket(host, port, local, localPort), host, port, true)
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress?, localPort: Int) =
        createSocket(Socket(host, port, local, localPort), host.hostName, port, true)
}
