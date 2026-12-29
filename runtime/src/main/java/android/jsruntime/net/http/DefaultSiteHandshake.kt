package android.jsruntime.net.http

import okhttp3.Call
import okhttp3.Handshake
import okhttp3.Protocol
import java.io.EOFException
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory

/** 只允许在初次 TLS 握手中断，且请求头尚未发送时重连。证书、主机名和协议校验失败不重试。 */
class DefaultSiteHandshake(onSent: (() -> Unit)? = null) : RequestProgress(onSent) {
    private val handshakes = mutableSetOf<Thread>()
    private val interrupted = mutableSetOf<IOException>()
    private var sent = false

    @Synchronized
    override fun secureConnectStart(call: Call) {
        handshakes.add(Thread.currentThread())
    }

    @Synchronized
    override fun secureConnectEnd(call: Call, handshake: Handshake?) {
        handshakes.remove(Thread.currentThread())
    }

    @Synchronized
    override fun requestHeadersStart(call: Call) {
        sent = true
    }

    @Synchronized
    override fun connectFailed(
        call: Call,
        inetSocketAddress: InetSocketAddress,
        proxy: Proxy,
        protocol: Protocol?,
        ioe: IOException,
    ) {
        if (handshakes.remove(Thread.currentThread()) && disconnected(ioe)) interrupted.add(ioe)
    }

    private fun disconnected(error: Throwable?): Boolean = when (error) {
        is EOFException -> true
        is SocketException -> error.message.equals("Connection reset", true) ||
            error.message.equals("Connection reset by peer", true)
        is SSLException -> disconnected(error.cause)
        else -> false
    }

    @Synchronized
    fun canRetry(error: Throwable): Boolean = !sent && error in interrupted && error.suppressed.all(::canRetry)
}

/** 只改变握手时的站点选择。原始 URL、信任管理器和 OkHttp 的主机名校验保持不变。 */
class DefaultSiteSocketFactory(private val delegate: SSLSocketFactory) : SSLSocketFactory() {
    override fun createSocket(socket: Socket, host: String, port: Int, autoClose: Boolean): Socket =
        delegate.createSocket(socket, null, port, autoClose)

    override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
    override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites
    override fun createSocket(host: String, port: Int): Socket = delegate.createSocket(host, port)
    override fun createSocket(address: InetAddress, port: Int): Socket = delegate.createSocket(address, port)
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket =
        delegate.createSocket(host, port, local, localPort)

    override fun createSocket(address: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket =
        delegate.createSocket(address, port, local, localPort)
}
