package android.jsruntime.net.tls

import android.app.Instrumentation
import android.net.ssl.SSLSockets
import android.os.Build
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import javax.net.ssl.SSLSocket

class TlsTransportTest {
    // 用服务端和客户端分别观测完整握手与恢复握手，检查同一上下文的缓存和新上下文的隔离。
    @Test
    fun systemSessionResumption() = runBlocking {
        val local = InetAddress.getByName("127.0.0.1")
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val credentials = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val service = credentials.sslContext()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        for (version in listOf("TLSv1.2", "TLSv1.3")) {
            if (version !in service.supportedSSLParameters.protocols) continue
            // A 与 B 使用同一证书和地址，只更换系统服务端上下文，独立核对旧票据是否仍被接受。
            val secondary = credentials.sslContext()
            val servers = listOf(service, service, secondary, secondary, secondary, service)
            object : ServerSocket(0, servers.size, local) {
                override fun accept() = TlsTransport(client = false) {}.also { implAccept(it) }
            }.use { server ->
                server.soTimeout = 6000
                val peer = async(Dispatchers.IO) {
                    servers.map { context ->
                        val wire = server.accept()
                        val socket = context.socketFactory.createSocket(wire, "127.0.0.1", wire.port, true)
                        (socket as SSLSocket).use { accepted ->
                            accepted.useClientMode = false
                            accepted.soTimeout = 5000
                            accepted.enabledProtocols = arrayOf(version)
                            if (Build.VERSION.SDK_INT >= 29 && SSLSockets.isSupportedSocket(accepted)) {
                                SSLSockets.setUseSessionTickets(accepted, true)
                            }
                            accepted.startHandshake()
                            accepted.outputStream.write(42)
                            wire.resumed(version)
                        }
                    }
                }
                val first = client.sslContext()
                val second = client.sslContext()
                val states = mutableListOf<Boolean?>()
                val counts = mutableListOf<String>()
                for (context in listOf(first, first, first, second, second, second)) {
                    TlsTransport {}.use { wire ->
                        wire.connect(InetSocketAddress(local, server.localPort))
                        val tls = context.socketFactory.createSocket(wire, "127.0.0.1", server.localPort, true) as SSLSocket
                        tls.use {
                            tls.soTimeout = 5000
                            TlsPolicy(null).configure(tls)
                            tls.enabledProtocols = arrayOf(version)
                            tls.sslParameters = tls.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                            tls.startHandshake()
                            val before = context.clientSessionContext.ids.toList().size
                            states.add(wire.resumed(version))
                            assertEquals(42, tls.inputStream.read())
                            val after = context.clientSessionContext.ids.toList().size
                            counts.add("$before/$after")
                        }
                    }
                }
                val serverStates = peer.await()
                InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                    putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\n$version resumed $states cached $counts\n")
                })
                assertEquals(listOf(false, true, false, false, true, false), states)
                assertEquals(states, serverStates)
            }
        }
    }

    // 使用真实的系统套接字验证公开握手参数，日志中只能出现记录头，不能包含应用正文。
    @Test
    fun systemHandshakeMetadata() = runBlocking {
        val local = InetAddress.getByName("127.0.0.1")
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val data = "private-payload".toByteArray()
        service.sslContext().serverSocketFactory.createServerSocket(0, 2, local).use { server ->
            server.soTimeout = 5000
            for (version in listOf("TLSv1.2", "TLSv1.3")) {
                if (version !in client.sslContext().supportedSSLParameters.protocols) continue
                val peer = async(Dispatchers.IO) {
                    (server.accept() as SSLSocket).use { socket ->
                        socket.soTimeout = 5000
                        if (Build.VERSION.SDK_INT >= 29 && SSLSockets.isSupportedSocket(socket)) {
                            SSLSockets.setUseSessionTickets(socket, true)
                        }
                        socket.enabledProtocols = arrayOf(version)
                        socket.startHandshake()
                        assertEquals(version, socket.session.protocol)
                        socket.outputStream.write(data)
                    }
                }
                val trace = mutableListOf<String>()
                TlsTransport { trace.add(it) }.use { transport ->
                    transport.trace = true
                    transport.connect(InetSocketAddress(local, server.localPort))
                    val socket = client.sslSocketFactory().createSocket(transport, "127.0.0.1", server.localPort, true)
                    (socket as SSLSocket).use {
                        it.soTimeout = 5000
                        if (Build.VERSION.SDK_INT >= 29 && SSLSockets.isSupportedSocket(it)) {
                            SSLSockets.setUseSessionTickets(it, true)
                        }
                        it.sslParameters = it.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                        val policy = TlsPolicy(Json.parseToJsonElement("""{"groups":[23]}""").jsonObject)
                        policy.configure(it)
                        it.startHandshake()
                        val received = it.inputStream.readBytes()
                        assertTrue(data.contentEquals(received))
                        assertTrue("$version trace size ${trace.size}", trace.any { line -> line.startsWith("Received Record") })
                        assertTrue(trace.any { line -> line.startsWith("Sent Record") })
                        assertTrue(trace.none { line -> line.contains("private-payload") })
                        assertTrue("$version group ${transport.group}", transport.group != null)
                        val match = runCatching { policy.verifyGroup(transport) }
                        assertEquals(transport.group == 23, match.isSuccess)
                        if (match.isFailure) assertEquals("ERR_TLS_NO_SUITABLE_GROUP", match.exceptionOrNull()?.message)
                        val actual = TlsPolicy(Json.parseToJsonElement("""{"groups":[${transport.group}]}""").jsonObject)
                        actual.verifyGroup(transport)
                        InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                            putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\n$version requested 23 negotiated ${transport.group}\n")
                        })
                        if (version == "TLSv1.2") {
                            assertTrue("Missing TLS 1.2 ticket", transport.ticket?.isNotEmpty() == true)
                        }
                    }
                }
                peer.await()
            }
        }
    }
}
