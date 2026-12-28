package android.jsruntime.net.tls

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

class TlsSessionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val address = InetAddress.getByName("127.0.0.1")
    private val certificate = HeldCertificate.Builder()
        .addSubjectAlternativeName("127.0.0.1")
        .addSubjectAlternativeName("one.test")
        .addSubjectAlternativeName("two.test")
        .build()
    private val serverContext = HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext()
    private val trust = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()

    private class Listener(local: InetAddress) : ServerSocket(0, 10, local) {
        init {
            soTimeout = 7000
        }

        override fun accept() = TlsTransport(client = false) {}.also { implAccept(it) }
    }

    private fun serve(server: Listener, version: String, greeting: Boolean = false, tls: SSLContext = serverContext): Boolean? {
        val wire = server.accept()
        val socket = tls.socketFactory.createSocket(wire, "127.0.0.1", wire.port, true)
        return (socket as SSLSocket).use { peer ->
            peer.useClientMode = false
            peer.soTimeout = 5000
            TlsPolicy(null).configure(peer)
            peer.enabledProtocols = arrayOf(version)
            peer.startHandshake()
            if (greeting) {
                // 系统服务端可能将 TLS 1.3 票据推迟到第一次写。客户端尚未注册数据监听。
                peer.outputStream.write(46)
                assertEquals(7, peer.inputStream.read())
            }
            peer.outputStream.write("ok".toByteArray())
            wire.resumed(peer.session.protocol)
        }
    }

    // 同一凭据不能越过端口、SNI、协议选项和脚本会话，未授权的主机名仍会被拒绝。
    @Test
    fun sessionScopeFollowsEndpointAndPolicy() = runBlocking {
        Listener(address).use { first ->
            Listener(address).use { second ->
                val original = SocketEndpoint("127.0.0.1", first.localPort, Transport.TLS)
                val other = original.copy(port = second.localPort)
                val access = SocketAccess(
                    endpoints = setOf(original, other),
                    tlsTrustManager = trust.trustManager,
                    tlsServerNames = mapOf(original to setOf("one.test", "two.test"), other to setOf("one.test")),
                )
                val script = """
                    const tls = require('node:tls')
                    const { once } = require('node:events')
                    module.exports = async (token, port = ${first.localPort}, servername = 'one.test', extra = {}, preset = false) => {
                      const session = token && Buffer.from(token, 'base64')
                      const socket = preset ? new tls.TLSSocket(null, { session }) : new tls.TLSSocket()
                      if (session && !preset) socket.setSession(session)
                      const connected = once(socket, 'secureConnect')
                      socket.connect({ host: '127.0.0.1', port, servername, maxVersion: 'TLSv1.2', ...extra })
                      await connected
                      const secret = socket.getSession().toString('base64')
                      const reused = socket.isSessionReused()
                      const body = await require('stream/consumers').text(socket)
                      require('assert').equal(body, 'ok')
                      return { token: secret, reused }
                    }
                """.trimIndent()
                val options = SessionOptions(
                    socketAccess = access,
                    modules = mapOf("connect.cjs" to script),
                    timeoutMillis = 15000,
                )
                val peer = async(Dispatchers.IO) { List(6) { serve(first, "TLSv1.2") } }
                val alternate = async(Dispatchers.IO) { serve(second, "TLSv1.2") }
                JavaScriptRuntime.connect(context).use { runtime ->
                    val token = runtime.openSession(options).use { session ->
                        session.execute(
                            """
                            const connect = require('./connect.cjs')
                            const assert = require('assert/strict')
                            const { token, reused } = await connect()
                            assert.equal(reused, false)
                            const other = await connect(token, ${second.localPort})
                            assert.equal(other.reused, false)
                            const diff = await connect(token, undefined, 'two.test')
                            assert.equal(diff.reused, false)
                            const options = await connect(token, undefined, 'one.test', { ALPNProtocols: ['http/1.1'] })
                            assert.equal(options.reused, false)
                            await assert.rejects(connect(token, undefined, 'not-granted.test'), { code: 'EACCES' })
                            assert.equal((await connect(token)).reused, true)
                            assert.equal((await connect(token, undefined, undefined, {}, true)).reused, true)
                            token
                            """.trimIndent(),
                        )
                    }
                    runtime.openSession(options).use { session ->
                        val value = session.execute("(await require('./connect.cjs')(${JsonPrimitive(token)})).reused")
                        assertEquals("false", value)
                    }
                }
                assertEquals(listOf(false, false, false, true, true, false), peer.await())
                assertEquals(false, alternate.await())
            }
        }
    }

    private suspend fun awaitTicket(host: String, port: Int, manager: X509TrustManager, response: String) {
        val endpoint = SocketEndpoint(host, port, Transport.TLS)
        val options = SessionOptions(
            socketAccess = SocketAccess(endpoints = setOf(endpoint), tlsTrustManager = manager),
            // 模拟器通过主机回环别名访问 Node.js 时，虚拟网卡可能在建立 TCP 连接前重传。
            timeoutMillis = if (host == "127.0.0.1") 12000 else 30000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const tls = require('tls')
                    const { once } = require('events')
                    const options = { host: '$host', port: $port, minVersion: 'TLSv1.3' }
                    const first = tls.connect(options)
                    const [session] = await once(first, 'session').catch(e => { throw Error('First ticket: ' + e.message) })
                    first.write(Buffer.of(7))
                    const receive = socket => require('stream/consumers').text(socket).catch(e => {
                      throw Error((socket === first ? 'First' : 'Second') + ' read: ' + e.message)
                    })
                    const value = await receive(first)
                    const second = tls.connect({ ...options, session })
                    await once(second, 'secureConnect').catch(e => { throw Error('Second handshake: ' + e.message) })
                    const reused = second.isSessionReused()
                    second.write(Buffer.of(7))
                    ;[value, reused, await receive(second)]
                    """.trimIndent(),
                )
                assertEquals("""["$response",true,"$response"]""", result)
            }
        }
    }

    // 客户端只等待 session。系统端先写一个字节，原生 Node 对端只发送协议票据，等客户端请求后才发应用数据。
    @Test
    fun waitForSessionBeforeSending() = runBlocking {
        if ("TLSv1.3" !in serverContext.supportedSSLParameters.protocols) return@runBlocking
        val args = InstrumentationRegistry.getArguments()
        val port = args.getString("tlsPeerPort")?.toInt()
        if (port != null) {
            val encoded = Base64.decode(args.getString("tlsPeerCertificate"), Base64.DEFAULT)
            val cert = CertificateFactory.getInstance("X.509").generateCertificate(encoded.inputStream()) as X509Certificate
            val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert).build()
            awaitTicket("10.0.2.2", port, trust.trustManager, "ok")
        } else {
            Listener(address).use { server ->
                val peer = async(Dispatchers.IO) { List(2) { serve(server, "TLSv1.3", greeting = true) } }
                awaitTicket("127.0.0.1", server.localPort, trust.trustManager, ".ok")
                assertEquals(listOf(false, true), peer.await())
            }
        }
    }

    // 使用宿主提供的共享客户端上下文时，单个服务轮换不能清除另一端点的记录或改变宿主缓存设置。
    @Test
    fun rotationPreservesHostCache() = runBlocking {
        val script = context.assets.open("audit/tls-resume.cjs").bufferedReader().use { it.readText() }
        val shared = trust.sslContext()
        val cache = shared.clientSessionContext
        val size = cache.sessionCacheSize
        val replacement = HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext()
        Listener(address).use { first ->
            Listener(address).use { other ->
                val endpoints = setOf(first, other).map { SocketEndpoint("127.0.0.1", it.localPort, Transport.TLS) }.toSet()
                val options = SessionOptions(
                    modules = mapOf("tls-resume.cjs" to script),
                    socketAccess = SocketAccess(endpoints = endpoints, tlsContext = shared),
                    timeoutMillis = 15000,
                )
                val unaffected = async(Dispatchers.IO) { List(2) { serve(other, "TLSv1.2") } }
                val rotated = async(Dispatchers.IO) {
                    List(2) { serve(first, "TLSv1.2") } + List(2) { serve(first, "TLSv1.2", tls = replacement) }
                }
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(options).use { session ->
                        val result = session.execute(
                            """
                            const tls = require('node:tls')
                            const { text } = require('node:stream/consumers')
                            const visit = async () => {
                              const socket = tls.connect({ host: '127.0.0.1', port: ${other.localPort}, maxVersion: 'TLSv1.2' })
                              await text(socket)
                            }
                            await visit()
                            const states = await require('./tls-resume.cjs').followRotation(${first.localPort}, 'TLSv1.2')
                            await visit()
                            states
                            """.trimIndent(),
                        )
                        val actual = rotated.await()
                        assertEquals(listOf(false, true, false), actual.take(3))
                        assertEquals(actual.joinToString(",", "[", "]"), result)
                    }
                }
                assertEquals(size, cache.sessionCacheSize)
                assertEquals(listOf(false, true), unaffected.await())
            }
        }
    }

    // 同一组脚本分别在原生 Node 和系统引擎上执行，另从服务端的真实握手核对是否复用。
    @Test
    fun sessionBufferReusesVerifiedConnections() = runBlocking {
        val source = context.assets.open("audit/tls-resume.cjs").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            for (version in listOf("TLSv1.2", "TLSv1.3")) {
                if (version !in serverContext.supportedSSLParameters.protocols) continue
                Listener(address).use { server ->
                    val peer = async(Dispatchers.IO) { List(7) { serve(server, version) } }
                    val expected = listOf(false, version == "TLSv1.2", true, true, false, false, true)
                    val target = SocketEndpoint("127.0.0.1", server.localPort, Transport.TLS)
                    val options = SessionOptions(
                        socketAccess = SocketAccess(endpoints = setOf(target), tlsTrustManager = trust.trustManager),
                        modules = mapOf("tls-resume.cjs" to source),
                        timeoutMillis = 15000,
                    )
                    runtime.openSession(options).use { session ->
                        val result = session.evaluate("require('./tls-resume.cjs')(${server.localPort}, '$version')")
                        assertEquals(version, JsonArray(expected.map { JsonPrimitive(it) }).toString(), result)
                        assertEquals(version, expected, peer.await())
                        val replacement = HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext()
                        val rotated = async(Dispatchers.IO) {
                            List(2) { serve(server, version) } + List(2) { serve(server, version, tls = replacement) }
                        }
                        val after = session.evaluate("require('./tls-resume.cjs').followRotation(${server.localPort}, '$version')")
                        assertEquals(version, "[false,true,false,true]", after)
                        assertEquals(version, listOf(false, true, false, true), rotated.await())
                    }
                }
            }
        }
    }
}
