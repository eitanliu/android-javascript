package android.jsruntime.net.tls

import android.app.Instrumentation
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.os.Bundle
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

class TlsServerSessionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
    private val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
    private val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()

    private suspend fun exchange(
        client: SSLContext,
        port: Int,
        version: String,
        https: Boolean,
        beforeRequest: suspend () -> Unit = {},
    ): Boolean? = TlsTransport {}.use { wire ->
        wire.connect(InetSocketAddress("127.0.0.1", port), 5000)
        val tls = client.socketFactory.createSocket(wire, "127.0.0.1", port, true) as SSLSocket
        tls.use {
            tls.soTimeout = 5000
            TlsPolicy(null).configure(tls)
            tls.enabledProtocols = arrayOf(version)
            tls.sslParameters = tls.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
            tls.startHandshake()
            beforeRequest()
            val request = if (https) "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n" else "request"
            tls.outputStream.write(request.toByteArray())
            val response = tls.inputStream.bufferedReader().readText()
            assertEquals("ok", response.substringAfter("\r\n\r\n"))
            wire.resumed(tls.session.protocol)
        }
    }

    private suspend fun rotate(runtime: JavaScriptRuntime, version: String, https: Boolean, scriptIdentity: Boolean) {
        val external = InstrumentationRegistry.getArguments().getString("tlsPeer") == "node"
        val created = AtomicInteger()
        val listener = if (scriptIdentity) {
            val other = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
            ListenEndpoint(0, tlsContext = HandshakeCertificates.Builder().heldCertificate(other).build().sslContext())
        } else {
            ListenEndpoint(0, tlsContextFactory = {
                created.incrementAndGet()
                service.sslContext()
            })
        }
        val options = SessionOptions(
            socketAccess = SocketAccess(listeners = setOf(listener)),
            timeoutMillis = 15000,
        )
        runtime.openSession(options).use { session ->
            val identity = if (scriptIdentity) {
                "cert: ${JsonPrimitive(cert.certificatePem())}, key: ${JsonPrimitive(cert.privateKeyPkcs8Pem())},"
            } else ""
            val port = session.execute(
                """
                const api = require('${if (https) "https" else "tls"}')
                const { once } = require('events')
                const settings = { $identity minVersion: '$version', maxVersion: '$version' }
                const states = globalThis.states = []
                const server = globalThis.server = api.createServer(settings)
                let complete
                if ($external) globalThis.completed = new Promise(resolve => { complete = resolve })
                server.on('secureConnection', peer => {
                  const info = peer.getSession()
                  states.push(Buffer.isBuffer(info) && info.length ? peer.isSessionReused() : 'missing')
                  if ($external) {
                    if (states.length === 2) server.setTicketKeys(require('crypto').randomBytes(48))
                    if (states.length === 4) server.setTicketKeys(original)
                    if (states.length === 6) complete()
                  }
                  if (!$https) peer.once('data', () => peer.end('ok'))
                })
                if ($https) server.on('request', (req, res) => res.end('ok'))
                globalThis.original = server.getTicketKeys()
                const ready = once(server, 'listening')
                server.listen(0, '127.0.0.1')
                await ready
                server.address().port
                """.trimIndent(),
            ).toInt()
            if (external) {
                val pem = Base64.encodeToString(cert.certificate.encoded, Base64.NO_WRAP)
                val api = if (https) "https" else "tls"
                InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                    putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nTLS_PEER $api $version $port $pem\n")
                })
                val result = session.execute("await completed; await new Promise(resolve => server.close(resolve)); states")
                assertEquals("[false,true,false,true,true,false]", result)
                assertEquals(if (scriptIdentity) 0 else 2, created.get())
                return@use
            }
            val a = trust.sslContext()
            val b = trust.sslContext()
            val saved = trust.sslContext()
            val connections = mutableListOf<Boolean?>()
            connections.add(exchange(a, port, version, https))
            connections.add(exchange(a, port, version, https))
            // 先完成握手再轮换。已建立的连接仍要成功收发，旧组下发的会话留到切回后使用。
            connections.add(exchange(saved, port, version, https) {
                session.execute("server.setTicketKeys(require('crypto').randomBytes(48))")
            })
            connections.add(exchange(a, port, version, https))
            connections.add(exchange(b, port, version, https))
            connections.add(exchange(b, port, version, https))
            session.execute("server.setTicketKeys(Buffer.from(original))")
            connections.add(exchange(saved, port, version, https))
            connections.add(exchange(b, port, version, https))
            val result = session.execute("await new Promise(resolve => server.close(resolve)); states")
            assertEquals("$version / HTTPS=$https", listOf(false, true, false, false, false, true, true, false), connections)
            assertEquals(connections.joinToString(",", "[", "]"), result)
            assertEquals(if (scriptIdentity) 0 else 2, created.get())
        }
    }

    // 两个协议版本和两种服务均验证轮换、旧标识恢复、既有连接以及两端实际握手状态。
    @Test
    fun rotateTicketContexts() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            for (version in listOf("TLSv1.2", "TLSv1.3")) {
                if (version !in serverContextProtocols()) continue
                for (https in listOf(false, true)) {
                    rotate(runtime, version, https, scriptIdentity = https == (version == "TLSv1.3"))
                }
            }
        }
    }

    private fun serverContextProtocols() = service.sslContext().supportedSSLParameters.protocols

    // 相同证书、端口和标识只在同一脚本会话内跨服务重启恢复，另一个会话必须完整握手。
    @Test
    fun serverTicketScopeFollowsScriptSession() = runBlocking {
        val address = InetAddress.getByName("127.0.0.1")
        val port = ServerSocket(0, 1, address).use { it.localPort }
        val created = AtomicInteger()
        val listener = ListenEndpoint(port, tlsContextFactory = {
            created.incrementAndGet()
            service.sslContext()
        })
        val options = SessionOptions(socketAccess = SocketAccess(listeners = setOf(listener)), timeoutMillis = 10000)
        JavaScriptRuntime.connect(context).use { runtime ->
            for (version in listOf("TLSv1.2", "TLSv1.3")) {
                if (version !in serverContextProtocols()) continue
                val previous = trust.sslContext()
                repeat(2) { index ->
                    val client = if (index == 0) previous else trust.sslContext()
                    val count = created.get() + 1
                    runtime.openSession(options).use { session ->
                        for (expected in listOf(false, true)) {
                            session.execute(
                                """
                                const { once } = require('events')
                                const options = { ticketKeys: Buffer.alloc(48, 5), minVersion: '$version', maxVersion: '$version' }
                                const server = globalThis.server = require('tls').createServer(options, peer => {
                                  globalThis.reused = peer.isSessionReused()
                                  peer.once('data', () => peer.end('ok'))
                                })
                                const ready = once(server, 'listening')
                                server.listen($port, '127.0.0.1')
                                await ready
                                true
                                """.trimIndent(),
                            )
                            val label = "$version session=$index resume=$expected"
                            if (index == 1 && !expected) {
                                assertEquals(label, false, exchange(previous, port, version, https = false))
                                assertEquals(label, "false", session.execute("reused"))
                            }
                            val actual = exchange(client, port, version, https = false)
                            val result = session.execute("await new Promise(resolve => server.close(resolve)); reused")
                            assertEquals(label, count, created.get())
                            assertEquals(label, expected, actual)
                            assertEquals(label, expected.toString(), result)
                        }
                    }
                }
            }
        }
    }

    // 宿主工厂出错后允许重试，但复用同一对象不会被误报为完成轮换。
    @Test
    fun factoryMustSupplyDistinctContexts() {
        val same = service.sslContext()
        val attempts = AtomicInteger()
        val listener = ListenEndpoint(0, tlsContextFactory = {
            if (attempts.incrementAndGet() == 1) error("Unavailable")
            same
        })
        TlsSessions(SocketAccess(listeners = setOf(listener))).use { sessions ->
            fun select(label: String): SSLContext {
                val settings = buildJsonObject { put("ticketSelector", label) }
                return sessions.server(listener, settings, TlsPolicy(settings))
            }
            assertEquals("Unavailable", assertThrows(IllegalStateException::class.java) { select("a") }.message)
            assertSame(same, select("a"))
            assertSame(same, select("a"))
            val failure = assertThrows(IllegalStateException::class.java) { select("b") }
            assertEquals("ERR_TLS_TICKET_KEYS_UNSUPPORTED", failure.message)
            assertSame(same, select("a"))
            assertEquals(3, attempts.get())
        }
    }

    // 固定宿主上下文没有可重新创建的身份，提前配置和监听后切换均报告不支持。
    @Test
    fun fixedServerContextRejectsTicketRotation() = runBlocking {
        val listener = ListenEndpoint(0, tlsContext = service.sslContext())
        val access = SocketAccess(listeners = setOf(listener))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                val result = session.execute(
                    """
                    const { once } = require('events')
                    const assert = require('assert/strict')
                    for (const name of ['tls', 'https']) {
                      const api = require(name)
                      const ticketKeys = require('crypto').randomBytes(48)
                      const unsupported = api.createServer({ ticketKeys })
                      const denied = once(unsupported, 'error')
                      unsupported.listen(0, '127.0.0.1')
                      assert.equal((await denied)[0].code, 'ERR_TLS_TICKET_KEYS_UNSUPPORTED')
                      const binding = api.createServer()
                      const pending = once(binding, 'error')
                      binding.listen(0, '127.0.0.1')
                      binding.setTicketKeys(ticketKeys)
                      assert.equal((await pending)[0].code, 'ERR_TLS_TICKET_KEYS_UNSUPPORTED')
                      const server = api.createServer()
                      const ready = once(server, 'listening')
                      server.listen(0, '127.0.0.1')
                      await ready
                      const expected = { code: 'ERR_TLS_TICKET_KEYS_UNSUPPORTED' }
                      assert.throws(() => server.setTicketKeys(ticketKeys), expected)
                      assert.throws(() => server.getTicketKeys(), expected)
                      await new Promise(resolve => server.close(resolve))
                    }
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
    }
}
