package android.jsruntime.net.tls

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.ServerFixture.connect
import android.jsruntime.net.ServerFixture.credentials
import android.jsruntime.net.ServerFixture.local
import android.jsruntime.net.ServerFixture.startServer
import android.jsruntime.net.ServerFixture.stopServer
import android.jsruntime.net.SocketAccess
import android.net.ssl.SSLSockets
import android.os.Build
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.net.Socket
import java.security.MessageDigest
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket

class TlsServerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 用实际 ClientHello 选择连接身份，核对 SNI、ALPN、按名称选择证书与恢复默认身份。
    @SdkSuppress(minSdkVersion = 29)
    @Test
    fun selectCertificateBeforeHandshake() = runBlocking {
        if (Build.VERSION.SDK_INT < 29) return@runBlocking
        val default = HeldCertificate.Builder().addSubjectAlternativeName("default.test").build()
        val selected = HeldCertificate.Builder()
            .addSubjectAlternativeName("choose.test")
            .addSubjectAlternativeName("name.test")
            .addSubjectAlternativeName("other.test")
            .build()
        val service = HandshakeCertificates.Builder().heldCertificate(default).build()
        val client = HandshakeCertificates.Builder()
            .addTrustedCertificate(default.certificate)
            .addTrustedCertificate(selected.certificate)
            .build()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                session.execute(
                    """
                    globalThis.choice = require('tls').createSecureContext({
                      key: ${JsonPrimitive(selected.privateKeyPkcs8Pem())},
                      cert: ${JsonPrimitive(selected.certificatePem())}
                    })
                    'ready'
                    """.trimIndent(),
                )
                val port = session.startServer(
                    "tls",
                    """
                    { ALPNCallback({ servername, protocols }) {
                      if (servername === 'choose.test') this.setKeyCert(choice)
                      return protocols.at(-1)
                    } }, socket => socket.end('ok')
                    """.trimIndent(),
                )
                fun checkPeer(name: String, expected: HeldCertificate) {
                    val secure = client.sslSocketFactory().createSocket("127.0.0.1", port) as SSLSocket
                    secure.use { socket ->
                        socket.soTimeout = 5000
                        socket.sslParameters = socket.sslParameters.apply {
                            endpointIdentificationAlgorithm = "HTTPS"
                            applicationProtocols = arrayOf("one", "two")
                            serverNames = listOf(SNIHostName(name))
                        }
                        socket.startHandshake()
                        assertEquals("two", socket.applicationProtocol)
                        assertEquals(expected.certificate, socket.session.peerCertificates.first())
                        assertEquals("ok", socket.inputStream.bufferedReader().readText())
                    }
                }
                checkPeer("choose.test", selected)
                session.execute("server.addContext('name.test', choice)")
                checkPeer("name.test", selected)
                session.execute("server.setSecureContext(choice)")
                checkPeer("other.test", selected)
                session.execute("server.setSecureContext({})")
                checkPeer("default.test", default)
                session.stopServer()
            }
        }
    }

    // 回环 TLS 服务端可在握手监听器内按当前连接导出数据，客户端独立计算后核对摘要。
    @SdkSuppress(minSdkVersion = 31)
    @Test
    fun tlsListenerExportsConnectionData() = runBlocking {
        if (Build.VERSION.SDK_INT < 31) return@runBlocking
        val (service, client) = credentials()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "tls",
                    """
                    { ALPNProtocols: ['runtime-test'] }, socket => {
                      if (socket.alpnProtocol !== 'runtime-test') return socket.destroy()
                      if (socket.getEphemeralKeyInfo() !== null || socket.getTLSTicket() !== undefined) return socket.destroy()
                      const value = socket.exportKeyingMaterial(32, 'EXPORTER-runtime-server', Buffer.of(1, 2))
                      socket.end(require('crypto').createHash('sha256').update(value).digest())
                    }
                    """.trimIndent(),
                )
                (connect(port, client, "runtime-test") as SSLSocket).use { socket ->
                    assertEquals("runtime-test", socket.applicationProtocol)
                    val label = "EXPORTER-runtime-server"
                    val value = checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, byteArrayOf(1, 2), 32))
                    val digest = MessageDigest.getInstance("SHA-256").digest(value)
                    val reply = ByteArray(digest.size)
                    DataInputStream(socket.inputStream).readFully(reply)
                    assertTrue(MessageDigest.isEqual(digest, reply))
                }
                session.stopServer()
            }
        }
    }

    // TCP 与 TLS 使用真实回环连接，检查接受的套接字、二进制回显及服务关闭。
    @Test
    fun tcpAndTlsEcho() = runBlocking {
        val (service, client) = credentials()
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0), ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                for (name in listOf("net", "tls")) {
                    val secure = name == "tls"
                    val port = session.startServer(
                        name,
                        """
                        socket => {
                          globalThis.accepted = [socket.encrypted === $secure, socket.remoteFamily, socket.localPort]
                          socket.once('data', data => socket.end(data))
                        }
                        """.trimIndent(),
                    )
                    assertTrue(port > 0)
                    assertEquals("true", session.evaluate("server.listening"))
                    assertEquals("ERR_SERVER_ALREADY_LISTEN", session.execute(
                        "try { server.listen(0) } catch (e) { return e.code }",
                    ))
                    connect(port, if (secure) client else null).use { peer ->
                        val data = byteArrayOf(42, 0, -1)
                        peer.getOutputStream().write(data)
                        assertTrue(data.contentEquals(peer.getInputStream().readBytes()))
                    }
                    assertEquals("""[true,"IPv4",$port]""", session.evaluate("accepted"))
                    session.stopServer()
                }
            }
        }
    }

    // 已监听的服务在下一次握手应用新协议限制，按 SNI 选择附加校验条件。
    @Test
    fun serverContextOnNewConnections() = runBlocking {
        val (service, client) = credentials("match.test", "blocked.test")
        val access = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val port = session.startServer(
                    "tls",
                    "peer => { peer.on('error', () => peer.destroy()); peer.end(peer.getProtocol() + '/' + peer.servername) }",
                )
                session.execute(
                    """
                    server.setSecureContext({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
                    server.addContext('match.test', { minVersion: 'TLSv1.2' })
                    server.addContext('blocked.test', { minVersion: 'TLSv1.3' })
                    globalThis.policyResult = new Promise(done => server.once('tlsClientError', failure => done(failure.code)))
                    'registered'
                    """.trimIndent(),
                )
                fun request(name: String): String {
                    val raw = Socket(local, port)
                    return (client.sslSocketFactory().createSocket(raw, name, port, true) as SSLSocket).use { socket ->
                        socket.soTimeout = 5000
                        socket.sslParameters = socket.sslParameters.apply {
                            serverNames = listOf(SNIHostName(name))
                            endpointIdentificationAlgorithm = "HTTPS"
                        }
                        socket.startHandshake()
                        socket.getInputStream().bufferedReader().readText()
                    }
                }
                assertEquals("TLSv1.2/match.test", request("match.test"))
                assertEquals("", request("blocked.test"))
                assertEquals("ERR_TLS_INVALID_PROTOCOL_VERSION", session.evaluate("policyResult"))
                session.stopServer()
            }
        }
    }
}
