package android.jsruntime.net.tls

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.net.ssl.SSLSockets
import android.os.Build
import android.util.Base64
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

class TlsSocketTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val local = InetAddress.getByName("127.0.0.1")

    // 客户端连接时接入临时证书，验证服务端实际收到该身份，且仍按原宿主信任配置校验对端。
    @Test
    fun scriptIdentityForMutualTls() = runBlocking {
        val identity = HeldCertificate.Builder().commonName("client").build()
        val serverKey = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(serverKey).addTrustedCertificate(identity.certificate).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(serverKey.certificate).build()
        val source = context.assets.open("audit/tls-identity.cjs").bufferedReader().use { it.readText() }
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val peer = async(Dispatchers.IO) {
                (server.accept() as SSLSocket).use { socket ->
                    socket.soTimeout = 5000
                    socket.needClientAuth = true
                    socket.startHandshake()
                    assertEquals(identity.certificate, socket.session.peerCertificates.first())
                    socket.outputStream.write(42)
                }
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)),
                tlsContext = client.sslContext(),
                tlsTrustManager = client.trustManager,
            )
            val options = SessionOptions(modules = mapOf("tls-identity.cjs" to source), socketAccess = access)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const identity = {
                          key: ${JsonPrimitive(identity.privateKeyPkcs8Pem())},
                          cert: ${JsonPrimitive(identity.certificatePem())}
                        }
                        const tls = require('tls')
                        const { X509Certificate } = require('crypto')
                        const roots = tls.getCACertificates()
                        require('assert').equal(roots.length, 1)
                        require('assert').equal(new X509Certificate(roots[0]).fingerprint256,
                          new X509Certificate(${JsonPrimitive(serverKey.certificatePem())}).fingerprint256)
                        const settings = { ecdhCurve: 'X25519:P-256:P-384:P-521:X25519MLKEM768' }
                        const actual = await require('./tls-identity.cjs')(${server.localPort}, settings, identity)
                        const expected = new (require('crypto').X509Certificate)(identity.cert)
                        actual === expected.fingerprint256
                        """.trimIndent(),
                    )
                    assertEquals("true", result)
                }
            }
            peer.await()
        }
    }

    // 在真实 TLS 1.2 和 1.3 连接中比较脚本与系统端的应用协议数据摘要，不输出密钥内容。
    @SdkSuppress(minSdkVersion = 31)
    @Test
    fun tlsExporterMatchesAndroidPeer() = runBlocking {
        if (Build.VERSION.SDK_INT < 31) return@runBlocking
        val cert = HeldCertificate.Builder().commonName("loopback").addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val script = context.assets.open("audit/tls-export.cjs").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
                server.soTimeout = 5000
                val access = SocketAccess(
                    endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)),
                    tlsContext = client.sslContext(),
                )
                for (version in listOf("TLSv1.2", "TLSv1.3")) {
                    val peer = async(Dispatchers.IO) {
                        (server.accept() as SSLSocket).use { socket ->
                            socket.soTimeout = 5000
                            if (SSLSockets.isSupportedSocket(socket)) SSLSockets.setUseSessionTickets(socket, true)
                            socket.enabledProtocols = arrayOf(version)
                            socket.sslParameters = socket.sslParameters.apply {
                                applicationProtocols = arrayOf("runtime-test")
                            }
                            socket.startHandshake()
                            assertEquals(version, socket.session.protocol)
                            assertEquals("runtime-test", socket.applicationProtocol)
                            val label = "EXPORTER-android-runtime-test"
                            val hash = MessageDigest.getInstance("SHA-256")
                            hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, null, 16)))
                            hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, byteArrayOf(), 24)))
                            hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(socket, label, byteArrayOf(3, 5, 7), 32)))
                            socket.outputStream.write(1)
                            socket.inputStream.read()
                            Base64.encodeToString(hash.digest(), Base64.NO_WRAP)
                        }
                    }
                    val options = SessionOptions(
                        modules = mapOf("tls-export.cjs" to script),
                        memoryFileSystem = version == "TLSv1.3",
                        socketAccess = access,
                    )
                    runtime.openSession(options).use { session ->
                        val result = session.evaluate("require('./tls-export.cjs')(${server.localPort})")
                        assertTrue(peer.await() == result)
                        val again = session.evaluate("lastNegotiation")
                        val expected = if (version == "TLSv1.3") "ERR_SSL_WRONG_SSL_VERSION" else "ERR_TLS_RENEGOTIATION_UNSUPPORTED"
                        assertEquals(expected, again)
                    }
                }
            }
        }
    }

    // 只允许为同一端点选择预授权的域名，握手仍验证证书和域名，分块写入后读取完整响应。
    @Test
    fun tlsAuthorizedServerName() = runBlocking {
        val issuer = HeldCertificate.Builder().certificateAuthority(1).commonName("issuer").build()
        val host = "endpoint.test"
        val leaf = HeldCertificate.Builder().commonName(host).addSubjectAlternativeName(host).signedBy(issuer).build()
        val service = HandshakeCertificates.Builder().heldCertificate(leaf, issuer.certificate).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(issuer.certificate).build()
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val serving = async(Dispatchers.IO) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream()
                    val data = ByteArray(1600)
                    var offset = 0
                    while (offset < data.size) {
                        val count = input.read(data, offset, data.size - offset)
                        check(count > 0)
                        offset += count
                    }
                    socket.getOutputStream().write(if (data.all { it == 37.toByte() }) 42 else 1)
                }
            }
            val endpoint = SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)
            val access = SocketAccess(
                endpoints = setOf(endpoint),
                tlsContext = client.sslContext(),
                tlsServerNames = mapOf(endpoint to setOf(host)),
            )
            val logs = CopyOnWriteArrayList<String>()
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(socketAccess = access, onConsole = { logs.add(it) })).use { session ->
                    val result = session.execute(
                        """
                        const tls = require('tls')
                        const { once } = require('events')
                        const options = { host: '127.0.0.1', port: ${server.localPort} }
                        const denied = tls.connect({ ...options, servername: 'unlisted.test' })
                        const [failure] = await once(denied, 'error')
                        const channel = new tls.TLSSocket()
                        channel.setServername('$host')
                        channel.enableTrace()
                        channel.disableRenegotiation()
                        channel.setMaxSendFragment(512)
                        const ready = once(channel, 'secureConnect')
                        channel.connect(options)
                        await ready
                        const certificate = channel.getPeerX509Certificate()
                        const chain = certificate.issuerCertificate
                        const received = once(channel, 'data')
                        channel.write(Buffer.alloc(1600, 37))
                        const [data] = await received
                        const state = [failure.code, channel.authorized, channel.servername, data[0],
                          channel.bytesWritten, Array.isArray(channel.getSharedSigalgs()),
                          channel.isSessionReused(), chain?.subject, chain && certificate.verify(chain.publicKey)]
                        channel.destroy()
                        state
                        """.trimIndent(),
                    )
                    assertEquals("""["EACCES",true,"endpoint.test",42,1600,true,false,"CN=issuer",true]""", result)
                    assertTrue(logs.any { it.startsWith("Sent Record") })
                    assertTrue(logs.any { it.startsWith("Received Record") })
                }
            }
            serving.await()
        }
    }

    // 仅在测试内信任临时证书，验证合法连接以及证书主机名不匹配的拒绝行为。
    @Test
    fun tlsPeerVerification() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            assertEquals("verified", tlsRequest(runtime, "127.0.0.1"))
            assertEquals("denied", tlsRequest(runtime, "other.invalid"))
        }
    }

    // 通过同一握手验证协议版本和附加 CA，脚本信任列表不能扩大 Android 宿主信任范围。
    @Test
    fun tlsContextCanOnlyNarrowHostTrust() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            assertEquals("verified", tlsRequest(runtime, "127.0.0.1", scriptTrust = true))
            assertEquals("denied", tlsRequest(runtime, "127.0.0.1", scriptTrust = false))
            assertEquals("denied", tlsRequest(runtime, "127.0.0.1", scriptTrust = true, trusted = false))
            runtime.openSession().use { session ->
                assertEquals(
                    "true",
                    session.execute(
                        """
                        const tls = require('tls')
                        const roots = tls.getCACertificates('system')
                        roots.length > 0 && roots.every(value => value.startsWith('-----BEGIN CERTIFICATE-----')) &&
                          tls.getCACertificates().length === roots.length
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    private suspend fun tlsRequest(
        runtime: JavaScriptRuntime,
        certificateHost: String,
        scriptTrust: Boolean? = null,
        trusted: Boolean = true,
    ): String = coroutineScope {
        val identity = HeldCertificate.Builder()
            .commonName(certificateHost)
            .addSubjectAlternativeName(certificateHost)
            .build()
        val service = HandshakeCertificates.Builder().heldCertificate(identity).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(identity.certificate).build()
        val authority = when (scriptTrust) {
            null -> null
            true -> identity.certificatePem()
            false -> HeldCertificate.Builder().commonName("unrelated.test").build().certificatePem()
        }
        service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
            server.soTimeout = 5000
            val serving = async(Dispatchers.IO) {
                server.accept().use { peer ->
                    peer.soTimeout = 5000
                    try {
                        (peer as SSLSocket).startHandshake()
                        if (peer.getInputStream().read() == 42) peer.getOutputStream().write(42)
                    } catch (error: IOException) {
                        if (certificateHost == "127.0.0.1" && trusted && scriptTrust != false) throw error
                    }
                }
            }
            val access = SocketAccess(
                endpoints = setOf(SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)),
                tlsContext = if (trusted) client.sslContext() else SSLContext.getDefault(),
            )
            val result = runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                session.execute(
                    """
                    const tls = require('tls')
                    const authority = ${JsonPrimitive(authority)}
                    if (authority) tls.setDefaultCACertificates([authority])
                    const secureContext = tls.createSecureContext({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
                    new Promise(resolve => {
                      const client = tls.connect({ port: ${server.localPort}, host: '127.0.0.1', secureContext }, () => {
                        client.write(Buffer.from([42]))
                      })
                      client.once('error', () => resolve('denied'))
                      client.once('data', chunk => {
                        try {
                          const certificate = client.getPeerX509Certificate()
                          const valid = client.authorized && chunk[0] === 42 &&
                            client.getProtocol() === 'TLSv1.2' && client.getCipher().name &&
                            client.getPeerCertificate().raw.length > 0 && certificate.checkIP('127.0.0.1') &&
                            require('tls').checkServerIdentity('127.0.0.1', certificate) === undefined &&
                            require('tls').checkServerIdentity('other.invalid', certificate)?.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
                          resolve(valid ? 'verified' : 'unexpected')
                        } catch (error) {
                          resolve(error.message)
                        } finally {
                          client.destroy()
                        }
                      })
                    })
                    """.trimIndent(),
                )
            }
            serving.await()
            result
        }
    }
}
